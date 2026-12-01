import { describe, expect, it, vi } from "vitest";
import { errorText, ignore, ignoredCounts } from "../../src/core/error-text";

describe("errorText", () => {
  it.each([
    { label: "Error", value: new Error("錯誤\r\n🙂\0"), expected: "錯誤\r\n🙂\0" },
    { label: "empty Error message", value: new Error(""), expected: "" },
    { label: "string", value: " raw\ntext ", expected: " raw\ntext " },
    { label: "null", value: null, expected: "null" },
    { label: "undefined", value: undefined, expected: "undefined" },
    { label: "object without a message", value: {}, expected: "[object Object]" },
    { label: "numeric message", value: { message: 0 }, expected: "0" },
    { label: "null message", value: { message: null, toString: () => "object text" }, expected: "object text" },
    { label: "symbol", value: Symbol("error"), expected: "Symbol(error)" },
  ])("preserves the string for $label", ({ value, expected }) => {
    expect(errorText(value)).toBe(expected);
  });

  it("returns a fixed fallback when reading the message throws", () => {
    const message = vi.fn(() => { throw new Error("getter failure"); });
    const value = Object.defineProperty({}, "message", { get: message });

    expect(errorText(value)).toBe("Unknown error");
    expect(message).toHaveBeenCalledTimes(1);
  });

  it("returns the same fallback when string conversion throws", () => {
    const value = { message: { toString() { throw new Error("conversion failure"); } } };
    expect(errorText(value)).toBe("Unknown error");
  });
});

describe("ignore", () => {
  it("counts up to 128 distinct reasons, then aggregates overflow without inspecting the error", () => {
    const message = vi.fn(() => { throw new Error("unreadable error"); });
    const value = Object.defineProperty({}, "message", { get: message });
    ignore("constructor", value);
    ignore("__proto__", value);
    const snapshot = ignoredCounts();

    for (let index = 0; index < 10_000; index++) {
      ignore(`reason-${index}`, value);
    }
    ignore("constructor", value);
    ignore("reason-9999", value);

    const counts = ignoredCounts();
    expect(counts.size).toBe(129);
    expect(counts.get("constructor")).toBe(2);
    expect(counts.get("__proto__")).toBe(1);
    expect(counts.get("reason-125")).toBe(1);
    expect(counts.has("reason-126")).toBe(false);
    expect(counts.has("reason-9999")).toBe(false);
    expect(counts.get("__overflow__")).toBe(9_875);
    expect(snapshot.get("constructor")).toBe(1);
    expect(snapshot.has("reason-0")).toBe(false);
    expect(message).not.toHaveBeenCalled();
  });
});
