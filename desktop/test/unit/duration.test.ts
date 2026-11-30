// formatDuration (contract/duration.ts) against the three helpers it replaced, copied here unchanged as the oracle:
// the rail's `elapsedText`, the rail workers' `duration` and the workers panel's `elapsed`.
import { describe, expect, it } from "vitest";
import { formatDuration } from "../../src/contract/duration";

// --- the old helpers, verbatim (renderer/rail-idle.ts, renderer/rail-workers.ts, renderer/worker-panel.ts) ---
function oldElapsedText(ms: number): string {
  const minutes = Math.floor(ms / 60_000);
  if (minutes < 1) return "<1m";
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return minutes % 60 ? `${hours}h ${minutes % 60}m` : `${hours}h`;
  return `${Math.floor(hours / 24)}d`;
}

const oldRailWords = {
  en: { minutes: (m: number) => `${m}m`, hours: (h: number, m: number) => `${h}h ${m}m` },
  "zh-Hant": { minutes: (m: number) => `${m} 分`, hours: (h: number, m: number) => `${h} 小時 ${m} 分` },
};
function oldDuration(ms: number, lang: string | null | undefined): string {
  const w = lang === "zh-Hant" ? oldRailWords["zh-Hant"] : oldRailWords.en;
  const minutes = Math.max(0, Math.round(ms / 60_000));
  return minutes < 60 ? w.minutes(minutes) : w.hours(Math.floor(minutes / 60), minutes % 60);
}

function oldPanelElapsed(ms: number): string {
  const minutes = Math.max(0, Math.round(ms / 60_000));
  return minutes < 60 ? `${minutes}m` : `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
}

// Boundaries of every branch: under a second, a second, a minute (and its rounding edge at 30 s), an hour, a day,
// several days, negatives, fractions, and the odd numbers an old caller could pass.
const MIN = 60_000;
const HOUR = 3_600_000;
const DAY = 86_400_000;
const inputs = [
  0, 1, 999, 1_000, 1_999, 29_999, 30_000, 44_999, 45_000, 59_999, MIN - 1, MIN, MIN + 1, 89_999, 90_000, 192_000,
  10 * MIN, 38 * MIN, 59 * MIN, 59 * MIN + 29_999, 59 * MIN + 30_000, 59 * MIN + 59_999, HOUR - 1, HOUR, HOUR + 1,
  HOUR + 29_999, HOUR + 30_000, 65 * MIN, 2 * HOUR, 2 * HOUR + 5 * MIN, 3_900_000, 23 * HOUR + 59 * MIN, 24 * HOUR - 1,
  DAY, DAY + HOUR, 3 * DAY, 3 * DAY + 23 * HOUR, 400 * DAY,
  -1, -999, -MIN, -HOUR, -DAY, 0.4, 1500.7, 59_999.5, Number.MAX_SAFE_INTEGER, Number.NaN, Infinity, -Infinity,
];
const langs = ["en", "zh-Hant", "fr", "zh-Hans", "", null, undefined] as const;

describe("formatDuration against the helpers it replaced", () => {
  it("short: the rail's elapsedText, for every input", () => {
    for (const ms of inputs) {
      expect(formatDuration(ms, { style: "short" }), `short ${ms}`).toBe(oldElapsedText(ms));
      for (const lang of langs) expect(formatDuration(ms, { style: "short", lang })).toBe(oldElapsedText(ms));
    }
  });

  it("rounded: the rail workers' duration in every language, and the workers panel's elapsed", () => {
    for (const ms of inputs) {
      for (const lang of langs) expect(formatDuration(ms, { style: "rounded", lang }), `rounded ${ms} ${String(lang)}`).toBe(oldDuration(ms, lang));
      expect(formatDuration(ms, { style: "rounded" }), `panel ${ms}`).toBe(oldPanelElapsed(ms));
      expect(formatDuration(ms, { style: "rounded", lang: "en" })).toBe(oldPanelElapsed(ms));
    }
  });
});

describe("formatDuration strings", () => {
  const cases: [style: "short" | "rounded", lang: string, ms: number, text: string][] = [
    ["short", "en", 30_000, "<1m"],
    ["short", "en", 38 * MIN, "38m"],
    ["short", "en", 2 * HOUR + 5 * MIN, "2h 5m"],
    ["short", "en", 2 * HOUR, "2h"],
    ["short", "zh-Hant", 3 * DAY + HOUR, "3d"],
    ["rounded", "en", 4 * MIN, "4m"],
    ["rounded", "en", 65 * MIN, "1h 5m"],
    ["rounded", "zh-Hant", 4 * MIN, "4 分"],
    ["rounded", "zh-Hant", 65 * MIN, "1 小時 5 分"],
    ["rounded", "en", -MIN, "0m"],
  ];
  it.each(cases)("%s %s %i -> %s", (style, lang, ms, text) => {
    expect(formatDuration(ms, { style, lang })).toBe(text);
  });
});
