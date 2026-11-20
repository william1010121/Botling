// The component pages main serves from botling-card://page/<token>. A frame that loads its page again (moved in the chat, an
// auto-refreshing card, a restored view) asks main for the same token, so a page a frame still shows must not fall out of the
// store: a page asked for or handed over again counts as the newest, and the same page handed over again keeps its token.
import { createHash, randomBytes } from "node:crypto";

export interface CardPage { html: string; panel: boolean; markdown?: boolean }

export class CardPages {
  private readonly pages = new Map<string, CardPage>();
  /** Content (page, kind) → token, so the same page handed over again is the page already served. */
  private readonly tokens = new Map<string, string>();
  private readonly keys = new Map<string, string>();

  /** `limit`: the most pages kept; the least recently served or handed over go first. */
  constructor(private readonly limit = 400) {}

  get size(): number { return this.pages.size; }

  /** The token a page is served at. `stored`: what is kept for it (a shot adds its probe). */
  add(html: string, panel = false, markdown = false, stored: (html: string) => string = (text) => text): string {
    const key = createHash("sha256").update(`${panel ? "p" : "-"}${markdown ? "m" : "-"}\0`).update(html).digest("hex");
    const known = this.tokens.get(key);
    if (known !== undefined && this.pages.has(known)) {
      this.touch(known);
      return known;
    }
    const token = randomBytes(18).toString("hex");
    this.pages.set(token, { html: stored(html), panel, ...(markdown ? { markdown } : {}) });
    this.tokens.set(key, token);
    this.keys.set(token, key);
    while (this.pages.size > this.limit) this.drop(this.pages.keys().next().value!);
    return token;
  }

  /** The page at `token`, which now counts as the newest; undefined when it was never made or has been dropped. */
  get(token: string): CardPage | undefined {
    const page = this.pages.get(token);
    if (page) this.touch(token);
    return page;
  }

  private touch(token: string): void {
    const page = this.pages.get(token)!;
    this.pages.delete(token);
    this.pages.set(token, page);
  }

  private drop(token: string): void {
    this.pages.delete(token);
    const key = this.keys.get(token);
    this.keys.delete(token);
    if (key !== undefined && this.tokens.get(key) === token) this.tokens.delete(key);
  }
}
