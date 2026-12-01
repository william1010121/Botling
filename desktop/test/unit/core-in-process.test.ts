import { rmSync } from "node:fs";
import { expect, it } from "vitest";
import { MAIN_BOT_ID } from "../../src/core/store/records";
import { startCoreInProcess } from "../helpers/core-in-process";
import { tempDir } from "../helpers";

it("uses the core contract, stops without leaving active resources, and starts independently again", async () => {
  const initialResources = process.getActiveResourcesInfo().sort();
  const initialSignals = [process.listenerCount("SIGTERM"), process.listenerCount("SIGINT")];
  const roots = [tempDir("core-in-process"), tempDir("core-in-process")];
  try {
    for (const dataDir of roots) {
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
      await expect(client.request({ type: "chat.snapshot" })).rejects.toThrow(/cancelled/);
      expect(process.getActiveResourcesInfo().sort()).toEqual(initialResources);
      expect([process.listenerCount("SIGTERM"), process.listenerCount("SIGINT")]).toEqual(initialSignals);
    }
  } finally {
    for (const root of roots) rmSync(root, { recursive: true, force: true });
  }
});
