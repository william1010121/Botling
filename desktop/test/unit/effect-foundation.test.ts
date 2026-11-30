import { mkdirSync, renameSync, symlinkSync, writeFileSync } from "node:fs";
import { open, type FileHandle } from "node:fs/promises";
import { join } from "node:path";
import * as Effect from "effect/Effect";
import { expect, it, vi } from "vitest";
import { backgroundTaskOutput } from "../../src/core/background-work";
import { workspaceRead } from "../../src/core/app-tools/read";
import { Logger, fromPromise, getAppRuntime, runPromise, toContractError, toPromise } from "../../src/core/effect";
import { runTestEffect } from "../../src/core/effect/testing";
import { runWriterDrain } from "../../src/server/store/writer-drain";
import { tempDir } from "../helpers";

vi.mock("node:fs/promises", { spy: true });

it("routes Effect log output to the sink as single lines", async () => {
  const write = vi.fn<(line: string) => void>();
  await runTestEffect(Effect.logInfo("three\nfour"), Logger.layerWith(write));
  expect(write.mock.calls.map(([line]) => line)).toEqual([expect.stringContaining("three\\nfour")]);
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
  const method = toPromise((key: string) => Effect.succeed(key.length));
  await expect(method("abc")).resolves.toBe(3);
});

it("retains workspace containment and the originally acquired directory identity", () => {
  const temp = tempDir("effect-workspace");
  const root = join(temp, "workspace");
  const outside = join(temp, "outside.txt");
  mkdirSync(root);
  writeFileSync(outside, "outside");
  writeFileSync(join(root, "inside.txt"), "inside");
  symlinkSync(outside, join(root, "link.txt"));

  const read = workspaceRead(root);
  const inside = read({ path: "inside.txt" });
  const refused = [read({ path: outside }), read({ path: "link.txt" })];
  // The retired directory keeps the identity acquired at the start; the new one at the same path is refused.
  renameSync(root, join(temp, "retired"));
  mkdirSync(root);
  writeFileSync(join(root, "inside.txt"), "replacement");
  refused.push(read({ path: "inside.txt" }));

  expect(inside).toEqual({ success: true, payload: { text: "inside", next_offset: null } });
  expect(refused.map((item) => item.success)).toEqual([false, false, false]);
});

it("maps a tagged error to its safe contract message without the cause", () => {
  const error = { _tag: "SafeError", message: "Could not do the thing.", cause: new Error("secret path /x") };
  expect(toContractError(error, "internal").toWire()).toEqual({ code: "internal", message: "Could not do the thing." });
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

it("falls back to the saved report when file.stat fails and still closes the handle", async () => {
  const file = mockOutputHandle();
  file.stat.mockRejectedValueOnce(new Error("stat failed"));
  await expect(backgroundTaskOutput(commandTask)).resolves.toBe("Saved report");
  expect(file.read).not.toHaveBeenCalled();
  expect(file.close).toHaveBeenCalledOnce();
});

it("lets a close failure win over a read failure, after trying to close once", async () => {
  const file = mockOutputHandle();
  const failure = new Error("close failed");
  file.read.mockRejectedValueOnce(new Error("read failed"));
  file.close.mockRejectedValueOnce(failure);
  await expect(backgroundTaskOutput(commandTask)).rejects.toBe(failure);
  expect(file.close).toHaveBeenCalledOnce();
});

it("falls back to the saved report when the output file cannot be opened, with nothing to close", async () => {
  vi.mocked(open).mockRejectedValueOnce(Object.assign(new Error("gone"), { code: "ENOENT" }));
  await expect(backgroundTaskOutput(commandTask)).resolves.toBe("Saved report");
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

it("drains one batch per immediate until no work is left, with I/O between batches", async () => {
  const order: string[] = [];
  let left = 3;
  const done = runWriterDrain(() => { order.push(`batch${left}`); return --left > 0; });
  setImmediate(() => order.push("io"));
  await done;
  expect(order).toEqual(["batch3", "io", "batch2", "batch1"]);
});

it("rejects the writer drain with the error a batch threw and runs no further batch", async () => {
  const failure = new Error("batch failed");
  const runBatch = vi.fn<() => boolean>(() => { throw failure; });
  await expect(runWriterDrain(runBatch)).rejects.toBe(failure);
  await new Promise<void>((resolve) => setImmediate(resolve));
  expect(runBatch).toHaveBeenCalledOnce();
});
