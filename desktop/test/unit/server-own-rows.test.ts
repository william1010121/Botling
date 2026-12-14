import { describe, expect, it } from "vitest";
import type { WireMessage } from "../../src/protocol";
import type { Rows } from "../../src/protocol/table-rows";
import { ownTableFrame } from "../../src/server/session/session-types";

describe("M5-14e: ownTableFrame", () => {
  const frame = (rows: Array<Record<string, unknown>>) => ({ t: "rows", stream: "srv:x", logId: "incown01", after: 2, to: 11, rows, more: false }) as unknown as WireMessage;
  it("keeps the batch's after/to and only the plugin and server rows (tombstones included); drops other kinds of rows", () => {
    const out = ownTableFrame(frame([
      { key: "machine", rev: 3, body: {} }, { key: "plugin:a", rev: 4, body: {} }, { key: "plugin:b", rev: 5, deleted: true },
      { key: "settings", rev: 6, body: {} }, { key: "audit:1", rev: 7, body: {} }, { key: "bot:b1", rev: 8, body: {} },
      { key: "weird:kind", rev: 9, body: {} }, { key: "server:s1", rev: 10, body: {} }, { key: "server:s2", rev: 11, deleted: true },
    ])) as Rows;
    // R15: `server:` rows carry a satellite's welcome.servers entry after attach.
    expect(out.rows.map((row) => row.key)).toEqual(["plugin:a", "plugin:b", "server:s1", "server:s2"]);
    expect([out.after, out.to, out.more, out.logId]).toEqual([2, 11, false, "incown01"]);
  });
  it("drops a reset and every frame that is not rows", () => {
    expect(ownTableFrame({ t: "reset", stream: "srv:x", logId: "incown01", retired: [], reason: "restored" } as unknown as WireMessage)).toBeNull();
  });
});
