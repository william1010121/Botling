// `chat.search` (core/chat-search.ts): which lines are found and in what order, and that botlingd's loop is given back.
import { describe, expect, it } from "vitest";
import type { MessageView } from "../../src/contract";
import { ChatSearch, SLICE_MS, type SearchedChat } from "../../src/core/chat-search";
import type { ChatRecord } from "../../src/core/store/records";

const rec = (id: string, text: string, date: number, role = "bot") => ({ id, text, date, role }) as ChatRecord;
const chat = (botId: string, records: ChatRecord[]): SearchedChat => ({ botId, records, view: (record) => ({ id: record.id, role: record.role, text: record.text, time: String(record.date), state: "done" }) as MessageView });
const search = (chats: SearchedChat[], query: string, limit = 10, key = "k") => new ChatSearch().run(chats, query, limit, key);

describe("chat.search", () => {
  it("finds lines of the named chats newest first, whatever their case, taking the words literally", async () => {
    const found = await search([chat("B1", [rec("a", "The **Cache (v2)** is `warm`", 1), rec("b", "nothing", 3)]), chat("B2", [rec("c", "cache (V2) again", 2, "user"), rec("d", "cache v2", 4)])], "cache (v2)");
    expect(found.hits.map((hit) => [hit.botId, hit.id, hit.match])).toEqual([["B2", "c", "cache (V2)"], ["B1", "a", "Cache (v2)"]]);
    expect(found.more).toBe(false);
    expect(found.hits[1]).toMatchObject({ before: "The ", after: " is warm" });
  });

  it("stops at the limit, keeping the newest of all the chats and saying there are more", async () => {
    const chats = [chat("B1", [1, 2, 9].map((i) => rec(`a${i}`, "word", i))), chat("B2", [5, 6, 7].map((i) => rec(`b${i}`, "word", i)))];
    expect(await search(chats, "word", 3)).toMatchObject({ hits: [{ id: "a9" }, { id: "b7" }, { id: "b6" }], more: true });
  });

  it("does not find words only a chart's marker says, and cuts the excerpt around the match", async () => {
    const found = await search([chat("B1", [rec("m", '<render id="abc123"/>', 1), rec("t", `${"x ".repeat(60)}abc123\n\n${"y ".repeat(90)}`, 2), rec("d", "abc123", 3, "divider")])], "abc123");
    expect(found.hits.map((hit) => hit.id)).toEqual(["t"]);
    expect(found.hits[0]!.before).toMatch(/^…(x )+$/);
    expect(found.hits[0]!.after).toMatch(/^ (y )+y?…$/);
    expect(found.hits[0]!.before.length).toBeLessThanOrEqual(31);
    expect(found.hits[0]!.after.length).toBeLessThanOrEqual(81);
  });

  it("gives the loop back during a long scan, and stops when the same key searches again", async () => {
    const many = [chat("B1", Array.from({ length: 400 }, (_, i) => rec(`n${i}`, "words", i)))];
    // Each line costs a millisecond: the scan takes many slices.
    const view = many[0]!.view;
    let read = 0;
    many[0]!.view = (record) => { read++; const until = performance.now() + 1; while (performance.now() < until); return view(record); };
    const finder = new ChatSearch();
    let turns = 0, running = true;
    const tick = () => { if (running) { turns++; setImmediate(tick); } };
    setImmediate(tick);
    const first = finder.run(many, "words", 1000, "phone");
    const other = finder.run([chat("B2", [rec("o", "words", 1)])], "words", 10, "other phone");
    await new Promise((resolve) => setTimeout(resolve, SLICE_MS * 3));
    const second = finder.run([], "words", 10, "phone");
    expect(await first).toEqual({ hits: [], more: false, superseded: true });
    running = false;
    expect(turns).toBeGreaterThan(1);
    expect(read).toBeLessThan(400);
    expect(await second).toEqual({ hits: [], more: false });
    expect((await other).hits).toHaveLength(1);
  });
});
