import { describe, expect, it } from "vitest";
import { decodeWireFrame, ROLE_TABLE, WIRE_MESSAGES } from "../../src/protocol";

describe("single-machine wire messages", () => {
  it("has a role for every wire message", () => {
    expect(Object.keys(ROLE_TABLE).sort()).toEqual(Object.keys(WIRE_MESSAGES).sort());
  });

  it("accepts own-table batches from the server only", () => {
    const message = { t: "rows", stream: "srv:local", logId: "local001", after: 1, to: 2, more: false, rows: [{ key: "plugin:example", rev: 2, deleted: true }] } as const;
    const wire = JSON.stringify(message);
    expect(decodeWireFrame(wire, "server", { local: true })).toMatchObject({ ok: true, message });
    expect(decodeWireFrame(wire, "fe", { local: true })).toMatchObject({ ok: false, reason: "role" });
  });
});
