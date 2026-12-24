// The component pages main serves from botling-card://page/<token>. A frame that loads its page again (moved in the chat, an
// auto-refreshing card, a restored view) asks main for the same token, so a page a frame still shows must not fall out of the
// store: a page asked for or handed over again counts as the newest, and the same page handed over again keeps its token.
import { createHash, randomBytes } from "node:crypto";
import { RESEARCH_TICKETS_VIEW } from "../contract/research-tickets";
import { TICKETS_PLUGIN } from "../core/plugins/catalog";

export interface CardPage { html: string; panel: boolean; markdown?: boolean; panelId?: string; csp?: string }

export class CardPages {
  private readonly pages = new Map<string, CardPage>();
  /** Content (page, kind) → token, so the same page handed over again is the page already served. */
  private readonly tokens = new Map<string, string>();
  private readonly keys = new Map<string, string>();

  /** The characters of all pages kept (what `maxChars` limits). */
  private chars = 0;

  /**
   * `limit`: the most pages kept; `maxChars`: the most characters of all pages together (a frame may hand over a page of up to a
   * million, so 400 of them would be 400 MB in main); the least recently served or handed over go first, the newest always stays.
   */
  constructor(private readonly limit = 400, private readonly maxChars = 120_000_000) {}

  get size(): number { return this.pages.size; }

  /** The token a page is served at. `stored`: what is kept for it (a shot adds its probe). */
  add(html: string, panel = false, markdown = false, stored: (html: string) => string = (text) => text, panelId?: string, csp?: string): string {
    const panelName = panel ? panelId : undefined;
    const key = createHash("sha256").update(`${panel ? "p" : "-"}${markdown ? "m" : "-"}${panelName ?? ""}\0${csp ?? ""}\0`).update(html).digest("hex");
    const known = this.tokens.get(key);
    if (known !== undefined) {
      this.touch(known);
      return known;
    }
    const token = randomBytes(18).toString("hex");
    const kept = stored(html);
    this.pages.set(token, { html: kept, panel, ...(markdown ? { markdown } : {}), ...(panelName ? { panelId: panelName } : {}), ...(csp ? { csp } : {}) });
    this.chars += kept.length;
    this.tokens.set(key, token);
    this.keys.set(token, key);
    while (this.pages.size > this.limit || (this.chars > this.maxChars && this.pages.size > 1)) this.drop(this.pages.keys().next().value!);
    return token;
  }

  /** The page at `token`, which now counts as the newest; undefined when it was never made or has been dropped. */
  get(token: string): CardPage | undefined {
    const page = this.pages.get(token);
    if (page) this.touch(token);
    return page;
  }

  isTicketPanel(token: string): boolean {
    return this.get(token)?.panelId === `${TICKETS_PLUGIN}/${RESEARCH_TICKETS_VIEW}`;
  }

  private touch(token: string): void {
    const page = this.pages.get(token)!;
    this.pages.delete(token);
    this.pages.set(token, page);
  }

  private drop(token: string): void {
    this.chars -= this.pages.get(token)?.html.length ?? 0;
    this.pages.delete(token);
    const key = this.keys.get(token);
    this.keys.delete(token);
    if (key !== undefined && this.tokens.get(key) === token) this.tokens.delete(key);
  }
}
