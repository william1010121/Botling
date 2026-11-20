import { describe, expect, it } from "vitest";
import { CardPages } from "../../src/main/card-pages";

// The pages main serves to component frames: a page a frame may still load again must stay served.
describe("CardPages", () => {
  it("serves what was added, as what was stored for it", () => {
    const pages = new CardPages(10);
    const token = pages.add("<p>a</p>", false, false, (html) => `${html}<!--probe-->`);
    expect(pages.get(token)).toEqual({ html: "<p>a</p><!--probe-->", panel: false });
    const markdown = pages.add("# r", false, true);
    expect(pages.get(markdown)).toEqual({ html: "# r", panel: false, markdown: true });
    expect(pages.get(pages.add("<p>p</p>", true))?.panel).toBe(true);
  });

  it("gives the same page the same token, and a different kind of page its own", () => {
    const pages = new CardPages(10);
    const token = pages.add("<p>a</p>");
    expect(pages.add("<p>a</p>")).toBe(token);
    expect(pages.size).toBe(1);
    expect(pages.add("<p>a</p>", true)).not.toBe(token);
    expect(pages.add("<p>a</p>", false, true)).not.toBe(token);
    expect(pages.add("<p>b</p>")).not.toBe(token);
  });

  it("drops the least recently used page past its limit", () => {
    const pages = new CardPages(3);
    const [a, b, c] = ["a", "b", "c"].map((name) => pages.add(name));
    pages.add("d");
    expect(pages.size).toBe(3);
    expect(pages.get(a!)).toBeUndefined();
    expect(pages.get(b!)).toBeDefined();
    expect(pages.get(c!)).toBeDefined();
  });

  it("keeps a page that a frame loaded again, however many pages came after it", () => {
    const pages = new CardPages(3);
    const shown = pages.add("shown");
    for (let i = 0; i < 20; i++) {
      pages.add(`other ${i}`);
      // The frame's reload asks for it; or its page is handed over again.
      if (i % 2) expect(pages.get(shown)).toBeDefined();
      else expect(pages.add("shown")).toBe(shown);
    }
    expect(pages.get(shown)?.html).toBe("shown");
  });

  it("hands a dropped page over again under a new token, and the old token stays gone", () => {
    const pages = new CardPages(2);
    const first = pages.add("a");
    pages.add("b");
    pages.add("c");
    expect(pages.get(first)).toBeUndefined();
    const again = pages.add("a");
    expect(again).not.toBe(first);
    expect(pages.get(again)?.html).toBe("a");
    expect(pages.get(first)).toBeUndefined();
  });

  it("never resolves a prototype key to a page", () => {
    const pages = new CardPages(2);
    for (const key of ["constructor", "__proto__", "toString"]) expect(pages.get(key)).toBeUndefined();
  });
});
