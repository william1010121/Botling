import { lstatSync, mkdirSync, readFileSync, renameSync, symlinkSync, writeFileSync } from "node:fs";
import { open, type FileHandle } from "node:fs/promises";
import { join } from "node:path";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { expect, it, vi } from "vitest";
import { backgroundTaskOutput } from "../../src/core/background-work";
import * as BackgroundWork from "../../src/core/background-work-effect";
import { Clock, Config, FileSystem, Logger, fromPromise, getAppRuntime, runPromise, toContractError, toPromise } from "../../src/core/effect";
import { runTestEffect } from "../../src/core/effect/testing";
import { tempDir } from "../helpers";

vi.mock("node:fs/promises", { spy: true });

it("runs test services without the app runtime and reads own env keys at use", async () => {
  const env = { BOTLING_EXAMPLE: "old" };
  const layers = Layer.merge(
    Layer.succeed(Clock.Clock, { currentTimeMillis: Effect.succeed(1_000) }),
    Config.layerWith(env),
  );
  const program = Effect.gen(function* () {
    const clock = yield* Clock.Clock;
    const config = yield* Config.Config;
    const before = yield* config.getEnv("BOTLING_EXAMPLE");
    env.BOTLING_EXAMPLE = "new";
    const after = yield* config.getEnv("BOTLING_EXAMPLE");
    return [yield* clock.currentTimeMillis, before, after, yield* config.getEnv("constructor")];
  });
  expect(await runTestEffect(program, layers)).toEqual([1_000, "old", "new", undefined]);
});

it("routes both log APIs to the core sink as single lines", async () => {
  const write = vi.fn<(line: string) => void>();
  const program = Effect.gen(function* () {
    const logger = yield* Logger.Logger;
    yield* logger.log("one\ntwo\u001b");
    yield* Effect.logInfo("three\nfour");
  });
  await runTestEffect(program, Logger.layerWith(write));
  expect(write.mock.calls.map(([line]) => line)).toEqual([
    "one\\u000atwo\\u001b",
    expect.stringContaining("three\\nfour"),
  ]);
});

it("shares the app runtime and keeps Promise work lazy, with rejection identity", async () => {
  const [first, second] = await Promise.all([getAppRuntime(), getAppRuntime()]);
  expect(first).toBe(second);
  const cause = new Error("existing caller checks identity");
  const start = vi.fn(async () => { throw cause; });
  const program = fromPromise(start);
  expect(start).not.toHaveBeenCalled();
  await expect(runPromise(program)).rejects.toBe(cause);
  expect(start).toHaveBeenCalledOnce();
  const method = toPromise((key: string) => Config.Config.use((service) => service.getEnv(key)));
  await expect(method("__proto__")).resolves.toBeUndefined();
});

it("retains workspace containment and the originally acquired directory identity", async () => {
  const temp = tempDir("effect-workspace");
  const root = join(temp, "workspace");
  const outside = join(temp, "outside.txt");
  mkdirSync(root);
  writeFileSync(outside, "outside");
  writeFileSync(join(root, "inside.txt"), "inside");
  symlinkSync(outside, join(root, "link.txt"));

  const program = Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const read = yield* fs.workspaceReader(root);
    const inside = yield* read({ path: "inside.txt" });
    const escape = yield* read({ path: outside });
    const link = yield* read({ path: "link.txt" });
    yield* Effect.sync(() => {
      renameSync(root, join(temp, "retired"));
      mkdirSync(root);
      writeFileSync(join(root, "inside.txt"), "replacement");
    });
    return [inside, escape, link, yield* read({ path: "inside.txt" })];
  });
  const [inside, ...refused] = await runTestEffect(program, FileSystem.layer);
  expect(inside).toEqual({ success: true, payload: { text: "inside", next_offset: null } });
  expect(refused.map((item) => item.success)).toEqual([false, false, false]);
});

it("writes app-owned state atomically and translates typed errors without exposing their cause", async () => {
  const path = join(tempDir("effect-atomic"), "settings.json");
  await runTestEffect(FileSystem.FileSystem.use((fs) => fs.writeTrustedFileAtomic(path, "{}")), FileSystem.layer);
  expect(readFileSync(path, "utf8")).toBe("{}");
  const failure = FileSystem.FileSystem.use((fs) => fs.writeTrustedFileAtomic(join(path, "child"), ""))
    .pipe(Effect.catchTags({ FileSystemError: (error) => Effect.succeed(error) }));
  const error = await runTestEffect(failure, FileSystem.layer);
  expect(error).toBeInstanceOf(FileSystem.FileSystemError);
  expect(error && toContractError(error, "internal").toWire()).toEqual({
    code: "internal",
    message: "Could not write the application file.",
  });
});

it("runs migrated task output directly through its service layer", async () => {
  const output = BackgroundWork.BackgroundWork.use((service) => service.output({
    id: "monitor", title: "Monitor", kind: "monitor", status: "running", startedAt: 0,
  }));
  await expect(runTestEffect(output, BackgroundWork.layer)).resolves.toBe("Watching; no event yet.");
});

it("replaces a symlink at the Effect write boundary without touching its referent", async () => {
  const path = join(tempDir("effect-atomic-link"), "settings.json");
  const outside = join(tempDir("effect-atomic-outside"), "settings.json");
  writeFileSync(outside, "untouched");
  symlinkSync(outside, path);

  await runTestEffect(FileSystem.FileSystem.use((fs) => fs.writeTrustedFileAtomic(path, "replacement")), FileSystem.layer);

  expect(lstatSync(path).isFile()).toBe(true);
  expect(readFileSync(path, "utf8")).toBe("replacement");
  expect(readFileSync(outside, "utf8")).toBe("untouched");
});

const commandTask = {
  id: "command", title: "Command", kind: "command", status: "completed", startedAt: 0,
  outputFile: "/unused/command.log", summary: "Saved report",
} as const;

function mockOutputHandle() {
  const file = {
    stat: vi.fn().mockResolvedValue({ size: 0 }),
    read: vi.fn().mockResolvedValue({ bytesRead: 0 }),
    close: vi.fn().mockResolvedValue(undefined),
  };
  vi.mocked(open).mockResolvedValueOnce(file as unknown as FileHandle);
  return file;
}

it("closes a command output handle after reading it", async () => {
  const file = mockOutputHandle();
  await expect(backgroundTaskOutput(commandTask)).resolves.toBe("Saved report");
  expect(file.close).toHaveBeenCalledOnce();
});

it("preserves the exact file close rejection across the Promise boundary", async () => {
  const file = mockOutputHandle();
  const failure = new Error("close failed");
  file.close.mockRejectedValueOnce(failure);
  await expect(backgroundTaskOutput(commandTask)).rejects.toBe(failure);
});

it("falls back to the saved report when file.read fails and still closes the handle", async () => {
  const file = mockOutputHandle();
  file.read.mockRejectedValueOnce(new Error("read failed"));
  await expect(backgroundTaskOutput(commandTask)).resolves.toBe("Saved report");
  expect(file.read).toHaveBeenCalledOnce();
  expect(file.close).toHaveBeenCalledOnce();
});

it("retries the runtime import after an initial failure", async () => {
  vi.resetModules();
  const failure = new Error("runtime import failed");
  vi.doMock("../../src/core/effect/app-live", () => { throw failure; });
  try {
    const { getAppRuntime: getRuntime } = await import("../../src/core/effect/runtime");
    await expect(getRuntime()).rejects.toThrow(/runtime import failed|mocking a module/);
    vi.doUnmock("../../src/core/effect/app-live");
    await expect(getRuntime()).resolves.toHaveProperty("runPromise");
  } finally {
    vi.doUnmock("../../src/core/effect/app-live");
  }
});
