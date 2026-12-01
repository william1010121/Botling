import { createHook } from "node:async_hooks";
import { rmSync } from "node:fs";
import { setImmediate as nextTurn } from "node:timers/promises";
import { expect, it } from "vitest";
import { MAIN_BOT_ID } from "../../src/core/store/records";
import { startCoreInProcess } from "../helpers/core-in-process";
import { tempDir } from "../helpers";

function trackResources() {
  const active = new Map<number, string>();
  const hook = createHook({
    init(id, type) {
      if (type === "Timeout" || type === "FSEVENTWRAP") active.set(id, type);
    },
    destroy(id) {
      active.delete(id);
    },
  }).enable();
  return { active, hook };
}

async function activeAfterDestroy(active: ReadonlyMap<number, string>) {
  // Node delivers async_hooks destroy callbacks asynchronously, including after clearInterval.
  await nextTurn();
  await nextTurn();
  return [...active.values()];
}

it("detects an unref'ed interval until it is cleared", async () => {
  const { active, hook } = trackResources();
  const interval = setInterval(() => {}, 60_000).unref();
  try {
    expect(await activeAfterDestroy(active)).toEqual(["Timeout"]);
    clearInterval(interval);
    expect(await activeAfterDestroy(active)).toEqual([]);
  } finally {
    clearInterval(interval);
    hook.disable();
  }
});

it("rejects env overrides that Core reads from the worker process", async () => {
  const dataDir = tempDir("core-in-process");
  try {
    await expect((async () => {
      const { stop } = startCoreInProcess({
        dataDir,
        engine: "fake",
        env: { BOTLING_GIT_PATH: "", BOTLING_APP_VERSION: "test" },
      });
      await stop();
    })()).rejects.toThrow("In-process core cannot override process.env keys: BOTLING_GIT_PATH, BOTLING_APP_VERSION.");
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }
});

function refedResourceTypes() {
  // Timeouts and fs.watch handles have identity-based tracking via async_hooks above.
  return new Set(process.getActiveResourcesInfo().filter((type) => type !== "Timeout" && type !== "FSEventWrap"));
}

it("uses the core contract, stops without leaving active resources, and starts independently again", async () => {
  const initialSignals = [process.listenerCount("SIGTERM"), process.listenerCount("SIGINT")];
  const roots = [tempDir("core-in-process"), tempDir("core-in-process")];
  try {
    for (const dataDir of roots) {
      const initialResources = refedResourceTypes();
      const { active, hook } = trackResources();
      try {
        const { client, stop } = startCoreInProcess({ dataDir, engine: "fake" });
        try {
          expect(() => startCoreInProcess({ dataDir, engine: "fake" })).toThrow(/Stop the previous/);
          const snapshot = await client.request({ type: "chat.snapshot", botId: MAIN_BOT_ID });
          expect(snapshot.chat?.messages).toEqual([]);
          expect(snapshot.settings?.developerMode).toBe(false);

          const changed: boolean[] = [];
          const unsubscribe = client.onEvent(({ event }) => {
            if (event.type === "settings.updated") changed.push(event.settings.developerMode);
          });
          try {
            await client.request({ type: "settings.set", change: { key: "developerMode", value: true } });
            expect(changed).toEqual([true]);
          } finally {
            unsubscribe();
          }
          await expect(client.request({ type: "chat.snapshot", botId: "00000000-0000-4000-8000-000000000099" })).rejects.toThrow(/not_found/);
        } finally {
          const stopped = stop();
          expect(stop()).toBe(stopped);
          await stopped;
        }
        expect(await activeAfterDestroy(active)).toEqual([]);
        await expect(client.request({ type: "chat.snapshot" })).rejects.toThrow(/cancelled/);
        expect([...refedResourceTypes()].filter((type) => !initialResources.has(type))).toEqual([]);
        expect([process.listenerCount("SIGTERM"), process.listenerCount("SIGINT")]).toEqual(initialSignals);
      } finally {
        hook.disable();
      }
    }
  } finally {
    for (const root of roots) rmSync(root, { recursive: true, force: true });
  }
});
