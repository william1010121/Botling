// The account quota history behind the Resource dispatch tab's burn line: at most a point a minute, only changes, only
// the current window, kept in quota-history.json (a broken file starts empty).
import { describe, expect, it, vi } from "vitest";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tempDir } from "../helpers";
import { QUOTA_POINTS_KEPT, QUOTA_WINDOWS_KEPT, QuotaHistory } from "../../src/core/quota-history";
import { UsageBook, usageView } from "../../src/core/usage";
import type { AntigravityQuotaView } from "../../src/contract";

// What the next Antigravity refresh answers (null: the real read).
const agyNext = vi.hoisted(() => ({ value: null as unknown }));
vi.mock("../../src/core/antigravity-quota", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/core/antigravity-quota")>();
  return { ...actual, refreshAntigravityQuota: (dir: string) => agyNext.value ? Promise.resolve(agyNext.value as AntigravityQuotaView) : actual.refreshAntigravityQuota(dir) };
});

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

describe("QuotaHistory guards (review of dispatch-b2)", () => {
  it("never throws into the reading path when the file cannot be saved", () => {
    // The folder is a plain file: every read and write of the state file fails.
    const blocked = join(tempDir("quota-history-blocked"), "not-a-folder");
    writeFileSync(blocked, "x");
    const history = new QuotaHistory(blocked);
    expect(() => history.note("claude.fiveHour", { used: 0.2, resetsAt: null }, T)).not.toThrow();
    expect(history.view()).toHaveLength(1);
  });

  it("keeps a small dip (the provider's rounding) in the same window and refuses a reading at a non-finite time", () => {
    const history = new QuotaHistory(tempDir("quota-history-dip"));
    history.note("claude.fiveHour", { used: 0.5, resetsAt: null }, T);
    history.note("claude.fiveHour", { used: 0.49, resetsAt: null }, T + MIN);
    expect(history.view()[0]!.points).toEqual([{ at: T, used: 0.5 }, { at: T + MIN, used: 0.49 }]);
    expect(history.note("codex.week", { used: 0.2, resetsAt: null }, Number.NaN)).toBe(false);
    expect(history.view().map(series => series.key)).toEqual(["claude.fiveHour"]);
  });

  it("makes room for a new window by dropping the one read longest ago, never one read as recently", () => {
    const history = new QuotaHistory(tempDir("quota-history-evict"));
    for (let i = 0; i < QUOTA_WINDOWS_KEPT; i++) history.note(`agy.g.${i}`, { used: 0.1, resetsAt: null }, T + (i === 3 ? 0 : MIN));
    expect(history.note("claude.fiveHour", { used: 0.2, resetsAt: null }, T + MIN)).toBe(true);
    const keys = history.view().map(series => series.key);
    expect(keys).toHaveLength(QUOTA_WINDOWS_KEPT);
    expect(keys).not.toContain("agy.g.3");
    expect(keys).toContain("claude.fiveHour");
    // Every kept window was read at T + 1 min: a reading at that same time makes no room.
    expect(history.note("codex.week", { used: 0.2, resetsAt: null }, T + MIN)).toBe(false);
    expect(history.view().map(series => series.key)).not.toContain("codex.week");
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

  it("records a refresh snapshot, and the Antigravity buckets the tab draws (the first enabled ones with a fraction)", async () => {
    agyNext.value = { status: "available", source: "antigravity_acp", seen: 1, buckets: [{ group: "pro", label: "5h", remainingFraction: 0.6 }] };
    const book = new UsageBook(tempDir("quota-history-refresh"), undefined, undefined, async () => ({ week: { used: 0.3, seen: 1 } }));
    try { await book.refresh(); } finally { agyNext.value = null; }
    expect(usageView(book.view()).quotaHistory?.map(series => series.key).sort()).toEqual(["agy.pro.5h", "claude.week", "codex.week"]);
    const agy = new UsageBook(tempDir("quota-history-agy"));
    const bucket = (label: string, extra: object = {}) => ({ group: "pro", label, remainingFraction: 0.75, resetsAt: RESET, ...extra });
    agy["trackAntigravity"]({ status: "unavailable", source: "antigravity_acp", reason: "busy" }, T);
    expect(agy.view().quotaHistory).toEqual([]);
    agy["trackAntigravity"]({ status: "available", source: "antigravity_acp", seen: 1, buckets: [
      bucket("off", { disabled: true }), { group: "pro", label: "none", resetsAt: RESET }, bucket("a"), bucket("b"), bucket("c"), bucket("d"), bucket("e"),
    ] }, T);
    expect(agy.view().quotaHistory?.map(series => series.key)).toEqual(["agy.pro.a", "agy.pro.b", "agy.pro.c", "agy.pro.d"]);
    expect(agy.view().quotaHistory?.[0]).toEqual({ key: "agy.pro.a", resetsAt: RESET, points: [{ at: T, used: 0.25 }] });
  });
});
