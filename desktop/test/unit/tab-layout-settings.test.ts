import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { CoreHarness, MAIN } from "../core-harness";
import { tempDir } from "../helpers";

const PROJECT = "B0000000-0000-4000-8000-000000000001";
const NOTE = "botling.note/note";
const BENCH = "card-bench/bench";
const PROGRESS = "progress/view";
const catalog = ["chat", NOTE, BENCH, PROGRESS];
const harnesses: CoreHarness[] = [];
afterEach(async () => { for (const core of harnesses.splice(0)) await core.kill(); });

it("keeps existing pins, persists tab arrangement through settings.set, and reads it back on restart", async () => {
  const dir = tempDir("tab-layout");
  mkdirSync(dir, { recursive: true });
  const path = join(dir, "settings.json");
  writeFileSync(path, JSON.stringify({
    pinnedTabs: { [MAIN]: [BENCH, "", BENCH, 17, "constructor"], [PROJECT.toLowerCase()]: [PROGRESS] },
    mainTabs: { [MAIN]: PROGRESS },
  }));
  const core = new CoreHarness(dir);
  harnesses.push(core);
  expect((await core.call({ type: "settings.get" })).tabLayouts).toMatchObject({
    [MAIN]: { order: [], shown: [BENCH] },
    [PROJECT]: { order: [], shown: [PROGRESS] },
  });

  const edit = (patch: Record<string, unknown>) => core.call({
    type: "settings.set", change: { key: "tabLayout", value: { botId: MAIN, catalog, ...patch } },
  });
  await edit({ order: ["chat", PROGRESS, BENCH, NOTE, BENCH] });
  await edit({ visibility: { tab: NOTE, shown: false } });
  await edit({ label: { tab: PROGRESS, text: "進度" } });
  await edit({ defaultTab: PROGRESS });
  await expect(edit({ visibility: { tab: "chat", shown: false } })).rejects.toThrow("bad_request");
  await expect(edit({ label: { tab: "chat", text: "Renamed" } })).rejects.toThrow("bad_request");
  await expect(edit({ label: { tab: "constructor", text: "Invalid" } })).rejects.toThrow("bad_request");
  await expect(edit({ label: { tab: PROGRESS, text: "x".repeat(41) } })).rejects.toThrow("bad_request");

  await core.kill();
  expect(JSON.parse(readFileSync(path, "utf8"))).not.toHaveProperty("pinnedTabs");
  const restarted = new CoreHarness(dir);
  harnesses.push(restarted);
  expect(await restarted.call({ type: "settings.get" })).toMatchObject({
    mainTabs: { [MAIN]: PROGRESS },
    tabLayouts: {
      [MAIN]: {
        order: ["chat", PROGRESS, BENCH, NOTE], shown: [BENCH], hidden: [NOTE], labels: { [PROGRESS]: "進度" }, defaultTab: PROGRESS,
      },
      [PROJECT]: { order: [], shown: [PROGRESS] },
    },
  });
});
