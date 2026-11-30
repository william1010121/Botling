import { describe, expect, it } from "vitest";
import { MESSAGES } from "../../src/protocol/messages";
import { decodeUnsub } from "../../src/protocol/unsub-schema";

const stream = "bot:0123abcd";

class Carrier {
  t = "unsub";
  stream = stream;
}

const withSymbol = { t: "unsub", stream, [Symbol("extra")]: 1 };
const withGetter = Object.defineProperty({ t: "unsub" }, "stream", { enumerable: true, get: () => stream });
const nullPrototype = Object.assign(Object.create(null) as object, { t: "unsub", stream });
const ownProtoKey = JSON.parse(`{"t":"unsub","stream":"${stream}","__proto__":null}`) as object;

describe("decodeUnsub keeps the Zod accept/refuse behavior (frame.ts then falls back to Zod)", () => {
  it.each([
    ["plain, reversed key order", { stream, t: "unsub" }],
    ["longest stream suffix", { t: "unsub", stream: `srv:${"x".repeat(64)}` }],
  ])("accepts %s and returns the Zod value", (_label, input) => {
    const expected = MESSAGES.unsub.parse(input);
    expect(decodeUnsub(input)).toStrictEqual(expected);
  });

  it.each([
    ["missing stream", { t: "unsub" }],
    ["invalid stream", { t: "unsub", stream: "other:server" }],
    ["overlong stream suffix", { t: "unsub", stream: `bot:${"x".repeat(65)}` }],
    ["unknown key", { t: "unsub", stream, extra: true }],
    ["own __proto__ key", ownProtoKey],
    ["wrong type", { t: "sub", stream }],
    ["non-string stream", { t: "unsub", stream: 7 }],
  ])("refuses %s, as Zod does", (_label, input) => {
    expect(MESSAGES.unsub.safeParse(input).success).toBe(false);
    expect(decodeUnsub(input)).toBeUndefined();
  });

  it.each([
    ["class instance", new Carrier()],
    ["symbol key", withSymbol],
    ["accessor property", withGetter],
    ["null prototype", nullPrototype],
  ])("defers the non-JSON input to the single Zod parse in frame.ts: %s", (_label, input) => {
    expect(decodeUnsub(input)).toBeUndefined();
  });

  it("never reads an accessor", () => {
    let reads = 0;
    const input = { t: "unsub", get stream() { reads += 1; return stream; } };
    expect(decodeUnsub(input)).toBeUndefined();
    expect(reads).toBe(0);
  });
});
