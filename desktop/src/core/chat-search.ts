// `chat.search` (the phone's search of chats): the lines of the named bots that say the words, newest first, read off the
// chats held in memory (no index). botlingd's one event loop runs it, so it gives the loop back every `SLICE_MS`, stops
// reading once `limit` newer lines are found and one more is known of, and stops when a later search under the same `key` supersedes it.
import type { MessageView, ResultOf } from "../contract";
import { readQuotedRow } from "../contract/quoted-row";
import { withoutRenderMarkers } from "./bot/view-functions";
import type { ChatRecord } from "./store/records";

export const SLICE_MS = 8;
/** Of one line, the words a reader of the chat is given; further on is not searched. */
export const SEARCHED_CHARS = 16_000;
const BEFORE = 30, AFTER = 80;

export interface SearchedChat { botId: string; records: ChatRecord[]; view(record: ChatRecord): MessageView }
type Hit = ResultOf<"chat.search">["hits"][number];

/** Around the match: one run of words, without the marks of bold and code. */
const squeeze = (text: string) => text.replace(/\*\*|`+/g, "").replace(/\s+/g, " ").replace(/^[\udc00-\udfff]|[\ud800-\udbff]$/g, "");

export class ChatSearch {
  private readonly latest = new Map<string, number>();
  private runs = 0;

  async run(chats: SearchedChat[], query: string, limit: number, key: string): Promise<ResultOf<"chat.search">> {
    const run = ++this.runs;
    this.latest.set(key, run);
    const needle = new RegExp(query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "iu");
    const hits: Array<Hit & { date: number }> = [];
    const seen = new Set<ChatRecord[]>();
    let more = false;
    let since = performance.now();
    // The chat written last first: its lines set how far back the others need reading.
    const newest = (chat: SearchedChat) => chat.records.at(-1)?.date ?? 0;
    for (const chat of [...chats].sort((a, b) => newest(b) - newest(a))) {
      const records = chat.records;
      if (seen.has(records)) continue;
      seen.add(records);
      for (let at = records.length - 1; at >= 0; at--) {
        if (performance.now() - since >= SLICE_MS) {
          await new Promise((resolve) => setImmediate(resolve));
          if (this.latest.get(key) !== run) return { hits: [], more: false, superseded: true };
          since = performance.now();
        }
        const record = records[at];
        if (!record || record.role === "divider") continue;
        // Past the limit one line that says them is all that is looked for: it tells there are more.
        const older = hits.length >= limit && record.date <= hits[limit - 1]!.date;
        if (older && more) break;
        if (!needle.test(record.text)) continue;
        // As the reader of the chat is given it.
        const view = chat.view(record);
        // A quoted waiting row is drawn as its name, its first fact and your words: those are what is searched.
        const quoted = view.role === "user" ? readQuotedRow(view.text) : null;
        const given = quoted ? [quoted.name, quoted.rows[0], quoted.words].join(" · ") : view.text;
        const text = withoutRenderMarkers(given.slice(0, SEARCHED_CHARS));
        const found = needle.exec(text);
        if (!found) continue;
        if (older) { more = true; break; }
        const from = Math.max(0, found.index - BEFORE), end = found.index + found[0].length;
        const hit = { botId: chat.botId, id: view.id, role: view.role, time: view.time, date: record.date,
          before: `${from ? "…" : ""}${squeeze(text.slice(from, found.index))}`, match: found[0].replace(/\s+/g, " "),
          after: `${squeeze(text.slice(end, end + AFTER))}${text.length > end + AFTER ? "…" : ""}` };
        const place = hits.findIndex((other) => other.date < record.date);
        hits.splice(place < 0 ? hits.length : place, 0, hit);
        if (hits.length > limit) { hits.pop(); more = true; }
      }
    }
    return { hits: hits.map(({ date: _date, ...hit }) => hit), more };
  }
}
