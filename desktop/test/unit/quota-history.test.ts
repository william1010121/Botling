// The account quota history behind the Resource dispatch tab's burn line: at most a point a minute, only changes, only
// the current window, kept in quota-history.json (a broken file starts empty).
import { describe, expect, it } from "vitest";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tempDir } from "../helpers";
import { QUOTA_POINTS_KEPT, QUOTA_WINDOWS_KEPT, QuotaHistory } from "../../src/core/quota-history";
import { UsageBook, usageView } from "../../src/core/usage";

const MIN = 60_000;
const T = Date.UTC(2026, 11, 15, 6, 0);
const RESET = T + 3 * 60 * MIN;

describe("QuotaHistory", () => {
  it("keeps one point a minute, skips unchanged readings and saves across a restart", () => {
    const dir = tempDir("quota-history");
    const history = new QuotaHistory(dir);
    expect(history.note("claude.fiveHour", { used: 0.2, resetsAt: RESET }, T)).toBe(true);
    expect(history.note("claude.fiveHour", { used: 0.2, resetsAt: RESET }, T + 2 * MIN)).toBe(false);
    expect(history.note("claude.fiveHour", { used: 0.25, resetsAt: RESET }, T + 3 * MIN)).toBe(true);
    // The same minute: the newer reading replaces the point.
    expect(history.note("claude.fiveHour", { used: 0.27, resetsAt: RESET }, T + 3 * MIN + 20_000)).toBe(true);
    expect(history.view()).toEqual([{ key: "claude.fiveHour", resetsAt: RESET, points: [{ at: T, used: 0.2 }, { at: T + 3 * MIN + 20_000, used: 0.27 }] }]);
    expect(new QuotaHistory(dir).view()).toEqual(history.view());
    // Clamped to 0…1; a bad reading is refused.
    expect(history.note("claude.fiveHour", { used: 7, resetsAt: RESET }, T + 5 * MIN)).toBe(true);
    expect(history.view()[0]!.points.at(-1)).toEqual({ at: T + 5 * MIN, used: 1 });
    expect(history.note("claude.fiveHour", { used: Number.NaN, resetsAt: RESET }, T + 6 * MIN)).toBe(false);
    expect(history.note("x".repeat(121), { used: 0.1, resetsAt: null }, T)).toBe(false);
  });

  it("starts over when the window resets (its reset time moves or the share falls) and learns a late reset time", () => {
    const history = new QuotaHistory(tempDir("quota-history-reset"));
    history.note("codex.week", { used: 0.5, resetsAt: null }, T);
    history.note("codex.week", { used: 0.6, resetsAt: RESET }, T + MIN);
    expect(history.view()[0]).toMatchObject({ resetsAt: RESET, points: [{ used: 0.5 }, { used: 0.6 }] });
    // A few seconds of drift in the reported reset is the same window.
    history.note("codex.week", { used: 0.61, resetsAt: RESET + 2_000 }, T + 2 * MIN);
    expect(history.view()[0]!.points).toHaveLength(3);
    history.note("codex.week", { used: 0.62, resetsAt: RESET + 7 * 24 * 60 * MIN }, T + 3 * MIN);
    expect(history.view()[0]).toEqual({ key: "codex.week", resetsAt: RESET + 7 * 24 * 60 * MIN, points: [{ at: T + 3 * MIN, used: 0.62 }] });
    history.note("codex.week", { used: 0.01, resetsAt: RESET + 7 * 24 * 60 * MIN }, T + 4 * MIN);
    expect(history.view()[0]!.points).toEqual([{ at: T + 4 * MIN, used: 0.01 }]);
  });

  it("caps points and windows", () => {
    const history = new QuotaHistory(tempDir("quota-history-cap"));
    for (let i = 0; i <= QUOTA_POINTS_KEPT + 5; i++) history.note("claude.week", { used: i / 1000, resetsAt: RESET }, T + i * MIN);
    const [week] = history.view();
    expect(week!.points).toHaveLength(QUOTA_POINTS_KEPT);
    expect(week!.points.at(-1)!.used).toBeCloseTo((QUOTA_POINTS_KEPT + 5) / 1000);
    for (let i = 0; i < QUOTA_WINDOWS_KEPT + 3; i++) history.note(`agy.g.${i}`, { used: 0.1, resetsAt: null }, T);
    expect(history.view()).toHaveLength(QUOTA_WINDOWS_KEPT);
  });

  it("starts empty from a broken or wrong-shaped file and writes it whole again", () => {
    const dir = tempDir("quota-history-corrupt");
    writeFileSync(join(dir, "quota-history.json"), "{not json");
    const broken = new QuotaHistory(dir);
    expect(broken.view()).toEqual([]);
    broken.note("claude.fiveHour", { used: 0.3, resetsAt: RESET }, T);
    expect(JSON.parse(readFileSync(join(dir, "quota-history.json"), "utf8"))).toEqual({ version: 1, windows: broken.view() });
    writeFileSync(join(dir, "quota-history.json"), JSON.stringify({ version: 1, windows: [{ key: "claude.fiveHour", resetsAt: null, points: [{ at: T, used: 3 }] }] }));
    expect(new QuotaHistory(dir).view()).toEqual([]);
  });
});

describe("UsageBook", () => {
  it("records each limit's reading in ms and hands the windows to usage.view", () => {
    const book = new UsageBook(tempDir("quota-history-book"));
    const swiftReset = (RESET - 978_307_200_000) / 1000;
    book.note("claude", { fiveHour: { used: 0.4, resetsAt: swiftReset, seen: 1 }, week: { used: 0.1, seen: 1 } });
    const view = usageView(book.view());
    expect(view.quotaHistory?.map(series => [series.key, series.resetsAt, series.points.map(point => point.used)])).toEqual([
      ["claude.fiveHour", RESET, [0.4]], ["claude.week", null, [0.1]],
    ]);
    expect(usageView({ ...book.view(), quotaHistory: undefined }).quotaHistory).toBeUndefined();
  });
});
