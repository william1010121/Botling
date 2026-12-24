// What a push leaves out (docs/remote-v1.md, "Pushed changes"): a list goes as runs `[start, length]` of the sequence
// the device already holds, and whole items for the rest. Both ends keep that sequence; nothing here reads a clock or a
// socket, so the page bundles it as it is.
export type Delta<T> = Array<[number, number] | T>;

/** `items` (with their hashes) against the hashes the device holds, in the order it holds them. */
export function diff<T extends { h: string }>(items: readonly T[], held: readonly string[]): Delta<T> {
  const at = new Map<string, number>();
  held.forEach((h, index) => { if (!at.has(h)) at.set(h, index); });
  const out: Delta<T> = [];
  let run: [number, number] | null = null;
  for (const item of items) {
    const next: number | null = run ? run[0] + run[1] : null;
    if (next !== null && held[next] === item.h) { run![1]++; continue; }
    const index = at.get(item.h);
    if (index === undefined) { run = null; out.push(item); continue; }
    run = [index, 1];
    out.push(run);
  }
  return out;
}

/** The sequence after `delta`, from the one held (null: the delta does not fit it, so the device reads again). */
export function patch<T>(held: readonly T[], delta: Delta<T>): T[] | null {
  const out: T[] = [];
  for (const part of delta) {
    if (!Array.isArray(part)) { out.push(part); continue; }
    const [start, length] = part;
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(length) || start < 0 || length < 1 || start + length > held.length) return null;
    for (let i = start; i < start + length; i++) out.push(held[i]!);
  }
  return out;
}
