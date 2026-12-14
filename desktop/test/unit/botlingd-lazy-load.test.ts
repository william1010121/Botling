// lazyLoad (src/server/botlingd-config.ts): botlingd loads its `satellites.*` handler on the first such command (review R04
// Low, fixed in review R05). A failed load must not be kept: the next command loads again.
import { describe, expect, it } from "vitest";
import { lazyLoad } from "../../src/server/botlingd-config";

describe("lazyLoad", () => {
  it("loads once and shares the value, also between calls made while it loads", async () => {
    let loads = 0;
    const get = lazyLoad(async () => ({ n: ++loads }));
    const [a, b] = await Promise.all([get(), get()]);
    expect(a).toBe(b);
    expect(await get()).toBe(a);
    expect(loads).toBe(1);
  });

  it("a failed load is not kept: the next call loads again, and its value is kept from then on", async () => {
    let loads = 0;
    const get = lazyLoad(async () => {
      loads++;
      if (loads === 1) throw new Error("import failed");
      return { n: loads };
    });
    const first = get();
    const shared = get(); // asked while the failing load runs: the same failure
    await expect(first).rejects.toThrow(/import failed/);
    await expect(shared).rejects.toThrow(/import failed/);
    const value = await get();
    expect(value).toEqual({ n: 2 });
    expect(await get()).toBe(value);
    expect(loads).toBe(2);
  });
});
