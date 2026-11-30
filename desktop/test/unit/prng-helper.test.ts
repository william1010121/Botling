// The shared seeded generator keeps the sequences of the six copies it replaced (the old mulberry32 body, inlined here).
import { describe, expect, it } from "vitest";
import { int, pick, seeded } from "../helpers/prng";

function oldMulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

describe("seeded random helper", () => {
  it("gives the first 5 outputs of the old function for the same seeds", () => {
    for (const seed of [7, 11, 13, 20261119, 0, 4294967295]) {
      const old = oldMulberry32(seed);
      const now = seeded(seed);
      expect(Array.from({ length: 5 }, now)).toEqual(Array.from({ length: 5 }, old));
    }
  });
  it("pick and int stay in range and replay from the seed", () => {
    const a = seeded(3);
    const b = seeded(3);
    const items = ["x", "y", "z"] as const;
    for (let i = 0; i < 50; i++) {
      const n = int(a, 5);
      expect(n).toBeGreaterThanOrEqual(0);
      expect(n).toBeLessThan(5);
      expect(items).toContain(pick(a, items));
      expect(int(b, 5)).toBe(n);
      pick(b, items);
    }
  });
});
