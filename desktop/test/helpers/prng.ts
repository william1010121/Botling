// One seeded random source for tests (mulberry32): the same seed gives the same numbers on every machine, so a failing
// random run is replayed from its seed. Pure functions; no state outside the returned closure.

/** A generator of numbers in [0, 1). */
export function seeded(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** One of `items`, chosen by `random`. */
export function pick<T>(random: () => number, items: readonly T[]): T {
  return items[Math.floor(random() * items.length)]!;
}

/** An integer in [0, below). */
export function int(random: () => number, below: number): number {
  return Math.floor(random() * below);
}
