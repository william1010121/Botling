// When a board's summary is made (src/catchup.ts `CatchUps.boardClosed` and `restoreBoards`): only for the board your line has just closed, only when
// the chat is in the notes board style and the board is long (enough replies, or enough words), never for a short board or an older one; a summary
// already in the cache comes back at no cost. The unread fold is off until the user turns it on.
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { tempDir, until } from "../../../test/helpers";
import manifest from "../package.json";
import {
  BOARD_TEXT_LIMIT, CatchUpCache, CatchUps, SETTING, catchUpSettings, foldable, intervalAfter, rangeKey,
  type CatchUpChat, type CatchUpSettings, type ChatRecord, type Summarizer,
} from "../src/catchup";

const id = (n: number) => `33333333-0000-4000-8000-${String(n).padStart(12, "0")}`;
const bot = (n: number, text = `bot ${n}`): ChatRecord => ({ id: id(n), role: "bot", text, date: 800_000_000 + n, engine: "claude" });
const user = (n: number): ChatRecord => ({ id: id(n), role: "user", text: `user ${n}`, date: 800_000_000 + n });
const chat = (records: ChatRecord[]): CatchUpChat => ({ id: "main", name: "Garden", records, unread: 0 });

function setup(options: { style?: boolean; settings?: Partial<CatchUpSettings>; summarizer?: Summarizer } = {}) {
  const state = { style: options.style ?? true };
  const summarizer = vi.fn<Summarizer>(options.summarizer ?? (async () => ["done"]));
  const changed = vi.fn();
  const cache = new CatchUpCache(join(tempDir("catchup-board"), "summaries.json"));
  const catchUps = new CatchUps({
    cache, summarizer,
    settings: () => ({ catchUpEnabled: false, catchUpThreshold: 3, intervalSummaryEnabled: false, intervalSummaryThreshold: 3, model: "m", engine: "codex", writingPrompt: null, ...options.settings }),
    language: () => "en", changed, boardStyle: () => state.style,
  });
  const views = (c: CatchUpChat) => catchUps.decorations(c).map((d) => ({ kind: d.data.kind, fold: d.fold, state: d.data.state, bullets: d.data.bullets }));
  return { catchUps, summarizer, changed, cache, state, views };
}
const settled = (catchUps: CatchUps, c: CatchUpChat) => until(() => catchUps.decorations(c).every((d) => d.data.state !== "loading"));

describe("which boards are summarized, and when", () => {
  it("the board your line has just closed, when it holds three replies: one summary, an interval summary folding exactly those replies", async () => {
    const { catchUps, summarizer, views } = setup();
    const c = chat([user(0), bot(1), bot(2), bot(3), user(4)]);
    catchUps.boardClosed(c, id(4));
    await settled(catchUps, c);
    expect(summarizer).toHaveBeenCalledTimes(1);
    expect(views(c)).toEqual([{ kind: "interval", fold: [id(1), id(2), id(3)], state: "ready", bullets: ["done"] }]);
  });

  it("a short board (two short replies) costs nothing: no model call, no decoration", async () => {
    const { catchUps, summarizer, views } = setup();
    const c = chat([user(0), bot(1), bot(2), user(3)]);
    catchUps.boardClosed(c, id(3));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(summarizer).not.toHaveBeenCalled();
    expect(views(c)).toEqual([]);
  });

  it("one reply that is long (as many words as the board's height holds) is a long board", async () => {
    const { catchUps, summarizer } = setup();
    const c = chat([user(0), bot(1, "x".repeat(BOARD_TEXT_LIMIT)), user(2)]);
    catchUps.boardClosed(c, id(2));
    await settled(catchUps, c);
    expect(summarizer).toHaveBeenCalledTimes(1);
    const short = chat([user(10), bot(11, "x".repeat(BOARD_TEXT_LIMIT - 1)), user(12)]);
    catchUps.boardClosed(short, id(12));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(summarizer).toHaveBeenCalledTimes(1);
  });

  it("the interval threshold of the settings is the number of replies that makes a board long", async () => {
    const strict = setup({ settings: { intervalSummaryThreshold: 5 } });
    const c = chat([user(0), bot(1), bot(2), bot(3), bot(4), user(5)]);
    strict.catchUps.boardClosed(c, id(5));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(strict.summarizer).not.toHaveBeenCalled();
    const loose = setup({ settings: { intervalSummaryThreshold: 4 } });
    loose.catchUps.boardClosed(c, id(5));
    await settled(loose.catchUps, c);
    expect(loose.summarizer).toHaveBeenCalledTimes(1);
  });

  it("only the board that line closes: an older long board is not summarized, however long (no backfill)", async () => {
    const { catchUps, summarizer, views } = setup();
    const c = chat([user(0), bot(1), bot(2), bot(3), bot(4), user(5), bot(6), user(7)]);
    catchUps.boardClosed(c, id(7));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(summarizer).not.toHaveBeenCalled();
    expect(views(c)).toEqual([]);
  });

  it("not in the Bubble style (the page says which): nothing is summarized, and it starts when the page says board", async () => {
    const { catchUps, summarizer, state } = setup({ style: false });
    const c = chat([user(0), bot(1), bot(2), bot(3), user(4)]);
    catchUps.boardClosed(c, id(4));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(summarizer).not.toHaveBeenCalled();
    state.style = true;
    catchUps.boardClosed(c, id(4));
    await settled(catchUps, c);
    expect(summarizer).toHaveBeenCalledTimes(1);
  });

  it("not for a line that is not the last, or not yours; and not for a chat whose first line of yours has nothing before it", async () => {
    const { catchUps, summarizer } = setup();
    const records = [user(0), bot(1), bot(2), bot(3), user(4), bot(5)];
    catchUps.boardClosed(chat(records), id(4));
    catchUps.boardClosed(chat(records), id(5));
    catchUps.boardClosed(chat([bot(1), bot(2), bot(3), user(4)]), id(4));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(summarizer).not.toHaveBeenCalled();
  });

  it("a question still waiting for your pick stays out of the summary (it stays in the board to be answered)", async () => {
    const { catchUps, views } = setup();
    const ask = { ...bot(2), choices: [{ label: "A" }, { label: "B" }] };
    const c = chat([user(0), bot(1), ask, bot(3), bot(4), user(5)]);
    catchUps.boardClosed(c, id(5));
    await settled(catchUps, c);
    expect(views(c)[0]!.fold).toEqual([id(1), id(3), id(4)]);
  });

  it("the same board again (a retried event) costs nothing more; a failed one is tried again and says it failed meanwhile", async () => {
    let fail = true;
    const { catchUps, summarizer, views } = setup({ summarizer: async () => { if (fail) throw new Error("no"); return ["ok"]; } });
    const c = chat([user(0), bot(1), bot(2), bot(3), user(4)]);
    catchUps.boardClosed(c, id(4));
    await settled(catchUps, c);
    expect(views(c)).toMatchObject([{ state: "failed" }]);
    fail = false;
    catchUps.boardClosed(c, id(4));
    await settled(catchUps, c);
    expect(views(c)).toMatchObject([{ state: "ready", bullets: ["ok"] }]);
    catchUps.boardClosed(c, id(4));
    expect(summarizer).toHaveBeenCalledTimes(2);
  });

  it("works with the old 'summarize between your messages' setting off, and does not turn it on: that setting keeps its own meaning in the Bubble style", async () => {
    const { catchUps, summarizer, state } = setup({ settings: { intervalSummaryEnabled: false } });
    const c = chat([user(0), bot(1), bot(2), bot(3), user(4)]);
    state.style = false;
    catchUps.closedInterval(c, id(4));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(summarizer).not.toHaveBeenCalled();
    state.style = true;
    catchUps.boardClosed(c, id(4));
    await settled(catchUps, c);
    expect(summarizer).toHaveBeenCalledTimes(1);
  });
});

describe("a summary already made comes back with no model call", () => {
  const records = [user(0), bot(1), bot(2), bot(3), user(4), bot(5), bot(6), bot(7), user(8), bot(9), bot(10), bot(11)];
  const first = () => foldable(intervalAfter(chat(records).records, id(0)));
  const second = () => foldable(intervalAfter(chat(records).records, id(4)));
  const third = () => foldable(intervalAfter(chat(records).records, id(8)));

  it("restoreBoards: each closed board whose summary is in the cache is drawn ready; the model is not called", async () => {
    const { catchUps, summarizer, cache, views, changed } = setup();
    cache.store(rangeKey(first(), "en"), ["first"], "m", null);
    cache.store(rangeKey(second(), "en"), ["second"], "m", null);
    catchUps.restoreBoards(chat(records));
    expect(views(chat(records))).toEqual([
      { kind: "interval", fold: [id(1), id(2), id(3)], state: "ready", bullets: ["first"] },
      { kind: "interval", fold: [id(5), id(6), id(7)], state: "ready", bullets: ["second"] },
    ]);
    expect(summarizer).not.toHaveBeenCalled();
    expect(changed).toHaveBeenCalled();
  });

  it("a board with no summary in the cache stays without one (no backfill), and the board after your last line (still open) is not restored", async () => {
    const { catchUps, summarizer, cache, views } = setup();
    cache.store(rangeKey(second(), "en"), ["second"], "m", null);
    cache.store(rangeKey(third(), "en"), ["open one"], "m", null);
    catchUps.restoreBoards(chat(records));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(views(chat(records)).map((view) => view.bullets)).toEqual([["second"]]);
    expect(summarizer).not.toHaveBeenCalled();
  });

  it("not in the Bubble style; and asking again changes nothing", () => {
    const { catchUps, cache, views, state, changed } = setup({ style: false });
    cache.store(rangeKey(first(), "en"), ["first"], "m", null);
    catchUps.restoreBoards(chat(records));
    expect(views(chat(records))).toEqual([]);
    state.style = true;
    catchUps.restoreBoards(chat(records));
    expect(views(chat(records))).toHaveLength(1);
    const calls = changed.mock.calls.length;
    catchUps.restoreBoards(chat(records));
    expect(changed.mock.calls.length).toBe(calls);
    expect(views(chat(records))).toHaveLength(1);
  });

  it("a summary in another language is another range: it is not restored", () => {
    const { catchUps, cache, views } = setup();
    cache.store(rangeKey(first(), "zh-Hant"), ["first"], "m", null);
    catchUps.restoreBoards(chat(records));
    expect(views(chat(records))).toEqual([]);
  });
});

describe("summaries of unread lines are off until the user turns them on", () => {
  it("the setting's default is off in the manifest and in the plugin's reading of it; a saved true turns them on", () => {
    expect(manifest.ccb.contributes.settings["botling.catchup.unread"].default).toBe(false);
    expect(catchUpSettings(() => undefined).catchUpEnabled).toBe(false);
    expect(catchUpSettings((key) => (key === SETTING.unread ? false : undefined)).catchUpEnabled).toBe(false);
    expect(catchUpSettings((key) => (key === SETTING.unread ? true : undefined)).catchUpEnabled).toBe(true);
  });
});

describe("probes (review of 2026-11-22)", () => {
  it("only replies count toward the words: a long tool line does not make a short board long", () => {
    const { catchUps, summarizer } = setup();
    const tool: ChatRecord = { id: id(2), role: "tool", text: "x".repeat(BOARD_TEXT_LIMIT * 2), date: 800_000_002 };
    catchUps.boardClosed(chat([user(0), bot(1), tool, user(3)]), id(3));
    // The model would be asked at once (run() calls it synchronously): nothing to wait for.
    expect(summarizer).not.toHaveBeenCalled();
  });

  it("an event about an earlier line of yours (late, or repeated after you wrote again) closes nothing", () => {
    const { catchUps, summarizer } = setup();
    catchUps.boardClosed(chat([user(0), bot(1), bot(2), bot(3), user(4)]), id(0));
    expect(summarizer).not.toHaveBeenCalled();
  });

  it("restoreBoards brings back only long boards: a short board's cached summary (made in the Bubble style) stays away", () => {
    const { catchUps, summarizer, cache, views } = setup();
    const records = [user(0), bot(1), user(2), bot(3), bot(4), bot(5), user(6)];
    cache.store(rangeKey(foldable(intervalAfter(records, id(0))), "en"), ["short"], "m", null);
    catchUps.restoreBoards(chat(records));
    expect(views(chat(records))).toEqual([]);
    expect(summarizer).not.toHaveBeenCalled();
  });

  it("restoreBoards looks at the newest 50 closed boards only", () => {
    const { catchUps, summarizer, cache, views } = setup();
    const records: ChatRecord[] = [];
    for (let b = 0; b < 52; b++) records.push(user(b * 4), bot(b * 4 + 1), bot(b * 4 + 2), bot(b * 4 + 3));
    records.push(user(52 * 4));
    for (let b = 0; b < 52; b++) cache.store(rangeKey(foldable(intervalAfter(records, id(b * 4))), "en"), [`board ${b}`], "m", null);
    catchUps.restoreBoards(chat(records));
    const shown = views(chat(records)).map((view) => view.bullets[0]);
    expect(shown).toHaveLength(50);
    expect(shown[0]).toBe("board 2");
    expect(shown.at(-1)).toBe("board 51");
    expect(summarizer).not.toHaveBeenCalled();
  });
});
