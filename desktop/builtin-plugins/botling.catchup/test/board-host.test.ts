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

// Every board has a switch that asks for its summary by hand (user, 2026-11-22: 「每一個白板都可以按…我可以手動觸發的」). The press is the footer
// button's own call (`CatchUps.interval`: the same summarizer and prompt). What is new here: a board still being written (the open one) is
// summarized as it stands, and that summary is only the board's final one when nothing changed by the time your next line closes it.
describe("a board's summary asked for by hand", () => {
  const gate = () => {
    let release!: (bullets: string[]) => void;
    let fail!: (error: Error) => void;
    const promise = new Promise<string[]>((resolve, reject) => { release = resolve; fail = reject; });
    return { promise, release, fail };
  };
  const detail = (catchUps: CatchUps, c: CatchUpChat) => catchUps.decorations(c).map((d) => ({ fold: d.fold, state: d.data.state, bullets: d.data.bullets, by: d.data.requestedBy, attempt: (d.data as { attempt?: number }).attempt }));

  it("a short closed board: one model call for one press; a second press while it is written starts nothing; a press on the ready one starts nothing", async () => {
    const held = gate();
    const { catchUps, summarizer, views } = setup({ summarizer: () => held.promise });
    const c = chat([user(0), bot(1), bot(2), user(3)]);
    expect(catchUps.interval(c, id(0))).toBe(true);
    expect(catchUps.interval(c, id(0))).toBe(true);
    expect(summarizer).toHaveBeenCalledTimes(1);
    expect(views(c)).toEqual([{ kind: "interval", fold: [id(1), id(2)], state: "loading", bullets: [] }]);
    held.release(["short one"]);
    await settled(catchUps, c);
    expect(views(c)).toEqual([{ kind: "interval", fold: [id(1), id(2)], state: "ready", bullets: ["short one"] }]);
    expect(catchUps.interval(c, id(0))).toBe(true);
    expect(summarizer).toHaveBeenCalledTimes(1);
  });

  it("it is asked with the same prompt as the automatic one (the board's lines, the writing preferences) and the settings' model and engine", async () => {
    const auto = setup({ settings: { engine: "claude", model: "claude-test", writingPrompt: "Be brief." } });
    const records = [user(0), bot(1), bot(2), bot(3), user(4)];
    auto.catchUps.boardClosed(chat(records), id(4));
    await settled(auto.catchUps, chat(records));
    const by = setup({ settings: { engine: "claude", model: "claude-test", writingPrompt: "Be brief." } });
    by.catchUps.interval(chat(records), id(0));
    await settled(by.catchUps, chat(records));
    expect(by.summarizer.mock.calls).toEqual(auto.summarizer.mock.calls);
    expect(by.summarizer.mock.calls[0]![1]).toBe("claude-test");
    expect(by.summarizer.mock.calls[0]![3]).toBe("claude");
  });

  it("a board with nothing to summarize (no reply, or only an open question) is refused: no call", () => {
    const { catchUps, summarizer } = setup();
    expect(catchUps.interval(chat([user(0), user(1)]), id(0))).toBe(false);
    const question: ChatRecord = { ...bot(2), choices: [{ label: "yes" }, { label: "no" }] };
    expect(catchUps.interval(chat([user(0), question, user(3)]), id(0))).toBe(false);
    expect(catchUps.interval(chat([user(0), bot(1)]), id(99))).toBe(false);
    expect(summarizer).not.toHaveBeenCalled();
  });

  it("a failure is a failed view the user asked for, each run has a newer `attempt`, and pressing again runs once more", async () => {
    const outcomes = [() => Promise.reject(new Error("no")), () => Promise.resolve(["second try"])];
    const { catchUps, summarizer } = setup({ summarizer: () => outcomes.shift()!() });
    const c = chat([user(0), bot(1), user(2)]);
    catchUps.interval(c, id(0));
    await until(() => detail(catchUps, c)[0]?.state === "failed");
    const failed = detail(catchUps, c)[0]!;
    expect(failed.by).toBe("user");
    expect(typeof failed.attempt).toBe("number");
    expect(catchUps.interval(c, id(0))).toBe(true);
    expect(summarizer).toHaveBeenCalledTimes(2);
    await settled(catchUps, c);
    const ready = detail(catchUps, c)[0]!;
    expect(ready).toMatchObject({ state: "ready", bullets: ["second try"] });
    expect(ready.attempt!).toBeGreaterThan(failed.attempt!);
  });

  it("a failed automatic summary is not marked as asked for by the user", async () => {
    const { catchUps } = setup({ summarizer: () => Promise.reject(new Error("no")) });
    const c = chat([user(0), bot(1), bot(2), bot(3), user(4)]);
    catchUps.boardClosed(c, id(4));
    await until(() => detail(catchUps, c)[0]?.state === "failed");
    expect(detail(catchUps, c)[0]!.by).toBeNull();
  });

  it("a closed board's summary is kept in the cache as the user's: it comes back after a restart, even for a short board (no model call)", async () => {
    const first = setup();
    const records = [user(0), bot(1), user(2)];
    first.catchUps.interval(chat(records), id(0));
    await settled(first.catchUps, chat(records));
    expect(first.cache.get(rangeKey(foldable(intervalAfter(records, id(0))), "en"))).toMatchObject({ bullets: ["done"], requestedBy: "user" });
    const second = setup();
    second.cache.store(rangeKey(foldable(intervalAfter(records, id(0))), "en"), ["done"], "m", "user");
    second.catchUps.restoreBoards(chat(records));
    expect(second.views(chat(records))).toEqual([{ kind: "interval", fold: [id(1)], state: "ready", bullets: ["done"] }]);
    expect(second.summarizer).not.toHaveBeenCalled();
  });

  describe("the board still being written (nothing of yours after it)", () => {
    it("is summarized as it stands, and what is made is not put in the cache (it is not the board's final summary)", async () => {
      const { catchUps, summarizer, cache, views } = setup();
      const open = [user(0), bot(1), bot(2)];
      expect(catchUps.interval(chat(open), id(0))).toBe(true);
      await settled(catchUps, chat(open));
      expect(summarizer).toHaveBeenCalledTimes(1);
      expect(views(chat(open))).toEqual([{ kind: "interval", fold: [id(1), id(2)], state: "ready", bullets: ["done"] }]);
      expect(cache.get(rangeKey(foldable(intervalAfter(open, id(0))), "en"))).toBeUndefined();
    });

    it("your next line with nothing changed in the board: the summary is the final one (no second call), and it is kept in the cache from then on", async () => {
      const { catchUps, summarizer, cache, views } = setup();
      const open = [user(0), bot(1), bot(2)];
      catchUps.interval(chat(open), id(0));
      await settled(catchUps, chat(open));
      const closed = [...open, user(3)];
      catchUps.boardClosed(chat(closed), id(3));
      expect(summarizer).toHaveBeenCalledTimes(1);
      expect(views(chat(closed))).toEqual([{ kind: "interval", fold: [id(1), id(2)], state: "ready", bullets: ["done"] }]);
      expect(cache.get(rangeKey(foldable(intervalAfter(closed, id(0))), "en"))).toMatchObject({ bullets: ["done"], requestedBy: "user" });
    });

    it("a long board the same way: the automatic summary at the end finds the asked one ready and makes no second call", async () => {
      const { catchUps, summarizer } = setup();
      const open = [user(0), bot(1), bot(2), bot(3)];
      catchUps.interval(chat(open), id(0));
      await settled(catchUps, chat(open));
      catchUps.boardClosed(chat([...open, user(4)]), id(4));
      expect(summarizer).toHaveBeenCalledTimes(1);
    });

    it("a reply came after the press: the old summary is dropped when your line closes the board; a short board then has none (the switch is idle again)", async () => {
      const { catchUps, summarizer, cache, views } = setup();
      const open = [user(0), bot(1)];
      catchUps.interval(chat(open), id(0));
      await settled(catchUps, chat(open));
      const grown = [user(0), bot(1), bot(2), user(3)];
      expect(views(chat(open))).toHaveLength(1);
      catchUps.boardClosed(chat(grown), id(3));
      expect(views(chat(grown))).toEqual([]);
      expect(summarizer).toHaveBeenCalledTimes(1);
      expect(cache.get(rangeKey(foldable(intervalAfter(grown, id(0))), "en"))).toBeUndefined();
      expect(cache.get(rangeKey(foldable(intervalAfter(open, id(0))), "en"))).toBeUndefined();
    });

    it("a reply came after the press and the board is long: the automatic summary is made for the whole board and replaces the old one", async () => {
      const answers = [["stale"], ["final"]];
      const { catchUps, summarizer, cache, views } = setup({ summarizer: async () => answers.shift()! });
      const open = [user(0), bot(1), bot(2)];
      catchUps.interval(chat(open), id(0));
      await settled(catchUps, chat(open));
      const closed = [user(0), bot(1), bot(2), bot(3), user(4)];
      catchUps.boardClosed(chat(closed), id(4));
      await settled(catchUps, chat(closed));
      expect(summarizer).toHaveBeenCalledTimes(2);
      expect(views(chat(closed))).toEqual([{ kind: "interval", fold: [id(1), id(2), id(3)], state: "ready", bullets: ["final"] }]);
      expect(cache.get(rangeKey(foldable(intervalAfter(closed, id(0))), "en"))).toMatchObject({ bullets: ["final"] });
    });

    it("the last reply grew while it was written (same lines, more words): the asked summary is dropped, a long board gets a fresh one", async () => {
      const answers = [["stale"], ["final"]];
      const { catchUps, summarizer, cache, views } = setup({ settings: { intervalSummaryThreshold: 1 }, summarizer: async () => answers.shift()! });
      const open = [user(0), bot(1, "half a sentence")];
      catchUps.interval(chat(open), id(0));
      await settled(catchUps, chat(open));
      const closed = [user(0), bot(1, "half a sentence, and the rest of it"), user(2)];
      catchUps.boardClosed(chat(closed), id(2));
      await settled(catchUps, chat(closed));
      expect(summarizer).toHaveBeenCalledTimes(2);
      expect(views(chat(closed)).map((view) => view.bullets)).toEqual([["final"]]);
      expect(cache.get(rangeKey(foldable(intervalAfter(closed, id(0))), "en"))).toMatchObject({ bullets: ["final"] });
    });

    it("the same, when no automatic summary is due (a short board): it is dropped and nothing is cached under the board's key", async () => {
      const { catchUps, cache, views } = setup();
      const open = [user(0), bot(1, "half")];
      catchUps.interval(chat(open), id(0));
      await settled(catchUps, chat(open));
      const closed = [user(0), bot(1, "half and the rest"), user(2)];
      catchUps.boardClosed(chat(closed), id(2));
      expect(views(chat(closed))).toEqual([]);
      expect(cache.get(rangeKey(foldable(intervalAfter(closed, id(0))), "en"))).toBeUndefined();
    });

    it("your line comes while it is still being written and nothing changed: it is kept, and written to the cache when it arrives", async () => {
      const held = gate();
      const { catchUps, summarizer, cache, views } = setup({ summarizer: () => held.promise });
      const open = [user(0), bot(1), bot(2)];
      catchUps.interval(chat(open), id(0));
      const closed = [...open, user(3)];
      catchUps.boardClosed(chat(closed), id(3));
      held.release(["late but right"]);
      await settled(catchUps, chat(closed));
      expect(summarizer).toHaveBeenCalledTimes(1);
      expect(views(chat(closed)).map((view) => view.bullets)).toEqual([["late but right"]]);
      expect(cache.get(rangeKey(foldable(intervalAfter(closed, id(0))), "en"))).toMatchObject({ bullets: ["late but right"] });
    });

    it("a summary of an older state that arrives after the board closed and grew is never shown or cached", async () => {
      const held = gate();
      const { catchUps, cache, views } = setup({ summarizer: () => held.promise });
      const open = [user(0), bot(1)];
      catchUps.interval(chat(open), id(0));
      const closed = [user(0), bot(1), bot(2), user(3)];
      catchUps.boardClosed(chat(closed), id(3));
      held.release(["old state"]);
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(views(chat(closed))).toEqual([]);
      expect(cache.get(rangeKey(foldable(intervalAfter(open, id(0))), "en"))).toBeUndefined();
      expect(cache.get(rangeKey(foldable(intervalAfter(closed, id(0))), "en"))).toBeUndefined();
    });

    it("a restart forgets it (the open board is not restored), and a board that was closed before is not affected by any of this", async () => {
      const { catchUps, cache, views } = setup();
      const open = [user(0), bot(1), bot(2)];
      catchUps.interval(chat(open), id(0));
      await settled(catchUps, chat(open));
      const again = setup();
      again.cache.store(rangeKey(foldable(intervalAfter(open, id(0))), "en"), ["x"], "m", "user");
      again.catchUps.restoreBoards(chat(open));
      expect(again.views(chat(open))).toEqual([]);
      expect(views(chat(open))).toHaveLength(1);
      expect(cache.get(rangeKey(foldable(intervalAfter(open, id(0))), "en"))).toBeUndefined();
    });
  });
});
