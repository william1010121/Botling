// Temporary (not kept in the branch): synthetic before/after of exports during a streaming turn.
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import type { Event as ContractEvent } from "../../src/contract";
import type { ChatRecord } from "../../src/core/store/records";
import { DbBotStores } from "../../src/server/botstore";
import { BotExports, botExportCallbacks } from "../../src/server/exports";
import type { Clock, TimerHandle } from "../../src/server/live/clock";
import { openServerStore } from "../../src/server/store";

async function run(turnDebounceMs: number, everyMs: number) {
  const root = mkdtempSync(join(tmpdir(), "exports-bench-")), dir = join(root, "bot");
  let t = 0, timers: Array<{ at: number; run: () => void }> = [], mainMs = 0, exportsRun = 0, chatWrites = 0;
  const clock: Clock = {
    now: () => t,
    setTimeout: (fn, ms) => { const timer = { at: t + ms, run: fn }; timers.push(timer); return timer as unknown as TimerHandle; },
    clearTimeout: (handle) => { timers = timers.filter((timer) => timer !== (handle as unknown)); },
  };
  const advance = (ms: number) => {
    t += ms;
    for (const timer of timers.filter((item) => item.at <= t)) {
      timers = timers.filter((item) => item !== timer);
      const began = performance.now(); timer.run(); mainMs += performance.now() - began;
    }
  };
  const server = await openServerStore(join(root, "data"));
  let stores: DbBotStores;
  const exports = new BotExports({
    openReader: () => server.openReader(), clock, turnDebounceMs, settled: (id) => stores.settled(id),
    onExported: (result) => { exportsRun += 1; if (result.written.includes("chat.json")) chatWrites += 1; },
  });
  stores = new DbBotStores(server, botExportCallbacks(new Map(), exports));
  const store = stores.open("bot-1", dir);
  const lines = Array.from({ length: 500 }, (_, i) => ({ id: `B0000000-0000-4000-8000-${String(i).padStart(12, "0")}`, role: i % 2 ? "user" : "bot", text: "x".repeat(11_400), date: 800_000_000 + i }) as ChatRecord);
  store.saveMessages(lines.slice(0, 499));
  await stores.durable();
  advance(500);
  mainMs = 0; exportsRun = 0; chatWrites = 0;
  exports.feed({ type: "turn.started", botId: "bot-1", turnId: "t", messageId: lines[499]!.id, head: "claude" } as ContractEvent);
  let text = "";
  for (let at = 0; at < 60_000; at += everyMs) {
    text += "word ";
    store.saveMessages([...lines.slice(0, 499), { ...lines[499]!, text }]);
    await stores.durable();
    advance(everyMs);
  }
  const began = performance.now();
  await exports.feed({ type: "turn.finished", botId: "bot-1", turnId: "t", messageId: lines[499]!.id, status: "done", text } as ContractEvent);
  mainMs += performance.now() - began;
  const bytes = statSync(join(dir, "chat.json")).size;
  exports.close(); await stores.durable(); await stores.close(); await server.close();
  rmSync(root, { recursive: true, force: true });
  return { turnDebounceMs, everyMs, exportsRun, chatWrites, mainMs: Math.round(mainMs), perExportMs: Math.round(mainMs / exportsRun), bytes };
}

it("synthetic: 60 s turn, 500-line chat", async () => {
  for (const everyMs of [250, 1_000, 4_000]) {
    for (const window of [500, 5_000]) process.stdout.write(`BENCH ${JSON.stringify(await run(window, everyMs))}\n`);
  }
  expect(true).toBe(true);
}, 600_000);
