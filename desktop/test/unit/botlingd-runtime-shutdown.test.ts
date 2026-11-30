import { rmSync } from "node:fs";
import { join } from "node:path";
import * as Effect from "effect/Effect";
import { expect, it, vi } from "vitest";
import { disposeAppRuntime, runPromise } from "../../src/core/effect/runtime";
import { readLockHolder } from "../../src/core/store/data-dir-lock";
import { Botlingd } from "../../src/server/botlingd";
import { botlingdEnv, testRoot } from "../botlingd-harness";
import { desktop } from "../helpers";

// Runtime disposal is irreversible. Keep this exit-boundary test isolated from other daemons.
it("keeps the app runtime alive until daemon.stop settles and releases the lock", async () => {
  const dataDir = testRoot("scope-dispose");
  try {
    const daemon = await Botlingd.start({ env: botlingdEnv(dataDir), outDir: join(desktop, "out"), log: () => undefined });
    let startClosing!: () => void;
    let finishClosing!: () => void;
    const closing = new Promise<void>((resolve) => { startClosing = resolve; });
    const finish = new Promise<void>((resolve) => { finishClosing = resolve; });
    const closeStore = daemon.store.close.bind(daemon.store);
    vi.spyOn(daemon.store, "close").mockImplementationOnce(async () => {
      startClosing();
      await finish;
      await closeStore();
    });
    const shutdown = daemon.stop().finally(disposeAppRuntime);
    try {
      await Promise.race([closing, shutdown]);
      expect(readLockHolder(dataDir)?.pid).toBe(process.pid);
      await expect(runPromise(Effect.void)).resolves.toBeUndefined();
    } finally {
      finishClosing();
      await shutdown;
    }
    expect(readLockHolder(dataDir)).toBeNull();
    await expect(runPromise(Effect.void)).rejects.toBeDefined();
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }
});
