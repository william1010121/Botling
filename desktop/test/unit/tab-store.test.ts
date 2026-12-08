import { existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { TabRow } from "../../src/contract/tabs";
import { boundBot, TabStore } from "../../src/core/tabs/tab-store";
import { tempDir } from "../helpers";

const row: TabRow = {
  id: "T-48815bbc-55c9-4ddf-a303-037c157e7c10", source: { kind: "view", plugin: "progress", view: "progress.tab" },
  bot: { mode: "own", botId: "child" }, createdAt: 1, pinned: false, hidden: false,
};

describe("tab bindings on disk", () => {
  it("reads missing data without writing, keeps legacy marks untouched, and isolates keys", () => {
    const dir = tempDir("tab-store");
    const legacy = join(dir, "plugin-tabs.json");
    writeFileSync(legacy, '{"progress/progress.tab":["owner"]}');
    const tabs = new TabStore(dir);
    expect(tabs.list("owner")).toEqual([]);
    expect(tabs.list("constructor")).toEqual([]);
    expect(tabs.list("__proto__")).toEqual([]);
    expect(existsSync(join(dir, "tabs.json"))).toBe(false);
    tabs.put("owner", row);
    tabs.put("other", { ...row, id: "T-b69dc634-6171-4f18-a727-df7a5be264ee", bot: { mode: "owner" } });
    const saved = new TabStore(dir);
    expect(saved.list("owner")).toEqual([row]);
    expect(boundBot("other", saved.list("other"), saved.list("other")[0]!)).toBe("other");
    expect(readFileSync(legacy, "utf8")).toBe('{"progress/progress.tab":["owner"]}');
  });

  it("preserves corrupt bytes before the first write", () => {
    const dir = tempDir("tab-corrupt");
    const path = join(dir, "tabs.json");
    const bytes = "{partially written";
    writeFileSync(path, bytes);
    const tabs = new TabStore(dir);
    expect(tabs.list("owner")).toEqual([]);
    expect(readFileSync(path, "utf8")).toBe(bytes);
    tabs.put("owner", row);
    const preserved = readdirSync(dir).find(file => file.startsWith("tabs.json.corrupt-"));
    expect(preserved).toBeTruthy();
    expect(readFileSync(join(dir, preserved!), "utf8")).toBe(bytes);
  });

  it("rejects path fragments, oversized UTF-8 JSON, and cycles in shared bindings", () => {
    expect(TabRow.safeParse({ ...row, id: "../../other" }).success).toBe(false);
    expect(TabRow.safeParse({ ...row, id: "T-../../other" }).success).toBe(false);
    const config = { text: '字'.repeat(2727) };
    expect(Buffer.byteLength(JSON.stringify(config))).toBe(8192);
    expect(TabRow.safeParse({ ...row, config }).success).toBe(true);
    expect(TabRow.safeParse({ ...row, config: { text: config.text + '"' } }).success).toBe(false);
    const cycle: TabRow = { ...row, bot: { mode: "shared", tabId: row.id } };
    expect(boundBot("owner", [cycle], cycle)).toBeNull();
  });
});
