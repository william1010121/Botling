import { expect, it, vi } from "vitest";

vi.mock("effect/Effect", () => { throw new Error("Effect loaded on a legacy fast path"); });

it("keeps background-work helpers, task output and unused-runtime shutdown independent of Effect", async () => {
  const work = await import("../../src/core/background-work");
  const { disposeAppRuntime } = await import("../../src/core/effect/runtime");

  expect(work.backgroundOutputFile("output_file: /tmp/task.log")).toBe("/tmp/task.log");
  await expect(work.backgroundTaskOutput({
    id: "monitor", title: "Monitor", kind: "monitor", status: "running", startedAt: 0,
  })).resolves.toBe("Watching; no event yet.");
  await expect(disposeAppRuntime()).resolves.toBeUndefined();
});
