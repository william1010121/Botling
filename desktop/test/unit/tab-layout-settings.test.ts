import { applySetting, settingsView } from "../../src/core/settings";
import { SettingsChange } from "../../src/contract";
import { EMPTY_TAB_LAYOUT, TabLayout } from "../../src/contract/tab-layout";
import { tabShortcutFor } from "../../src/contract/shortcuts";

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

it("keeps valid fields in a damaged layout through the next settings edit", () => {
  const raw = { tabLayouts: { [MAIN]: { ...EMPTY_TAB_LAYOUT, order: [BENCH, NOTE], shown: [BENCH], hidden: 123,
    labels: { [BENCH]: "Results" }, defaultTab: NOTE } } };
  const changed = applySetting(raw, { key: "tabLayout", value: { botId: MAIN, catalog, visibility: { tab: PROGRESS, shown: false } } });
  expect(settingsView(changed).tabLayouts?.[MAIN]).toEqual({
    ...EMPTY_TAB_LAYOUT, order: ["chat", BENCH, NOTE, PROGRESS], shown: [BENCH], hidden: [PROGRESS], labels: { [BENCH]: "Results" }, defaultTab: NOTE,
  });
});

it("caps migrated pins, ignores invalid bot ids, and honors a saved layout over stale pins", () => {
  const pins = Array.from({ length: 35 }, (_, i) => `plugin/view-${i}`);
  const saved = { ...EMPTY_TAB_LAYOUT, hidden: [BENCH] };
  expect(settingsView({ pinnedTabs: { [MAIN]: [BENCH], [PROJECT]: pins, "invalid bot id": [NOTE] },
    tabLayouts: { [MAIN]: saved } }).tabLayouts).toEqual({
    [MAIN]: saved, [PROJECT]: { ...EMPTY_TAB_LAYOUT, shown: pins.slice(0, 30) },
  });
});

it("keeps catalog edits in bounds and folds case without discarding unavailable tabs", () => {
  const gone = "removed/view";
  const raw = { tabLayouts: { [MAIN]: { ...EMPTY_TAB_LAYOUT, order: ["chat", NOTE, gone, BENCH], defaultTab: BENCH } } };
  const changed = applySetting(raw, { key: "tabLayout", value: {
    botId: MAIN.toLowerCase(), catalog: ["chat", NOTE, BENCH], order: [gone, BENCH, "chat", NOTE],
    visibility: { tab: gone, shown: true }, label: { tab: gone, text: "Unavailable" }, defaultTab: gone,
  } });
  expect(changed.tabLayouts).toEqual({
    [MAIN]: { ...EMPTY_TAB_LAYOUT, order: ["chat", BENCH, gone, NOTE], defaultTab: BENCH },
  });
});

it("expires unavailable layout history and keeps the most recently edited bot", () => {
  const inactive = Array.from({ length: 99 }, (_, i) => `removed/view-${i}`);
  const bots = Object.fromEntries(Array.from({ length: 499 }, (_, i) => [`bot-${i}`, EMPTY_TAB_LAYOUT]));
  const raw = { tabLayouts: { [MAIN]: { ...EMPTY_TAB_LAYOUT, order: ["chat", ...inactive], shown: [inactive[0]!] }, ...bots } };
  const changed = applySetting(raw, { key: "tabLayout", value: { botId: MAIN, catalog } });
  const result = settingsView(changed).tabLayouts?.[MAIN];
  expect(result?.order).toEqual(["chat", ...inactive.slice(3), NOTE, BENCH, PROGRESS]);
  expect(result?.shown).toEqual([]);
  const next = applySetting(changed, { key: "tabLayout", value: { botId: PROJECT, catalog } });
  expect(settingsView(next).tabLayouts).toHaveProperty(MAIN);
  expect(settingsView(next).tabLayouts).not.toHaveProperty("bot-0");
});

it("rejects invalid edit and layout fields at their contract boundaries", () => {
  const value = { botId: MAIN, catalog };
  const tabs = Array.from({ length: 101 }, (_, i) => `plugin/view-${i}`);
  for (const patch of [{ order: tabs }, { catalog: tabs.slice(0, 53) }, { unknown: true }, { label: { tab: NOTE, text: "line\nline" } }]) {
    expect(SettingsChange.safeParse({ key: "tabLayout", value: { ...value, ...patch } }).success).toBe(false);
  }
  expect(TabLayout.safeParse({ ...EMPTY_TAB_LAYOUT, extra: true }).success).toBe(false);
  expect(TabLayout.safeParse({ ...EMPTY_TAB_LAYOUT, labels: Object.fromEntries(tabs.map((key) => [key, "Label"])) }).success).toBe(false);
  expect(tabShortcutFor("prefix-mainTab2")).toBeNull();
  expect(tabShortcutFor("mainTab23")).toBeNull();
});
