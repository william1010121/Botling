import { describe, expect, it } from "vitest";
import type { WireMessage } from "../../src/protocol";
import type { Rows } from "../../src/protocol/table-rows";
import { ownTableFrame } from "../../src/server/session/session-types";

describe("M5-14e: ownTableFrame", () => {
  const frame = (rows: Array<Record<string, unknown>>) => ({ t: "rows", stream: "srv:x", logId: "incown01", after: 2, to: 9, rows, more: false }) as unknown as WireMessage;
  it("keeps the batch's after/to and only the plugin rows (tombstones included); drops other kinds of rows", () => {
    const out = ownTableFrame(frame([
      { key: "machine", rev: 3, body: {} }, { key: "plugin:a", rev: 4, body: {} }, { key: "plugin:b", rev: 5, deleted: true },
      { key: "settings", rev: 6, body: {} }, { key: "audit:1", rev: 7, body: {} }, { key: "bot:b1", rev: 8, body: {} },
      { key: "weird:kind", rev: 9, body: {} },
    ])) as Rows;
    expect(out.rows.map((row) => row.key)).toEqual(["plugin:a", "plugin:b"]);
    expect([out.after, out.to, out.more, out.logId]).toEqual([2, 9, false, "incown01"]);
  });
  it("drops a reset and every frame that is not rows", () => {
    expect(ownTableFrame({ t: "reset", stream: "srv:x", logId: "incown01", retired: [], reason: "restored" } as unknown as WireMessage)).toBeNull();
  });
});
