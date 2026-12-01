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

// Web/src/tasks.ts `elapsed`, verbatim; `t` is the page's words, reproduced from the removed tasks.elapsed* locale strings.
const oldTaskWords = {
  en: { tasks_elapsedHours: "{h} h {m} min", tasks_elapsedMinutes: "{m} min {s} sec", tasks_elapsedSeconds: "{s} sec" },
  "zh-Hant": { tasks_elapsedHours: "{h} 小時 {m} 分", tasks_elapsedMinutes: "{m} 分 {s} 秒", tasks_elapsedSeconds: "{s} 秒" },
};
function oldTaskElapsed(ms: number, lang: "en" | "zh-Hant"): string {
  const t = (key: string, vars: Record<string, number>): string =>
    oldTaskWords[lang][key.replace(".", "_") as keyof (typeof oldTaskWords)["en"]].replace(/\{(\w+)\}/g, (_, k: string) => String(vars[k]));
  const seconds = Math.max(0, Math.floor(ms / 1000));
  const hours = Math.floor(seconds / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  if (hours > 0) return t("tasks.elapsedHours", { h: hours, m: minutes });
  if (minutes > 0) return t("tasks.elapsedMinutes", { m: minutes, s: seconds % 60 });
  return t("tasks.elapsedSeconds", { s: seconds });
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

describe("formatDuration exact against Web/src/tasks.ts elapsed", () => {
  it("every input, in both page languages", () => {
    for (const ms of inputs) {
      for (const lang of ["en", "zh-Hant"] as const) expect(formatDuration(ms, { style: "exact", lang }), `exact ${ms} ${lang}`).toBe(oldTaskElapsed(ms, lang));
    }
  });
  it.each([[45_000, "45 sec", "45 秒"], [192_000, "3 min 12 sec", "3 分 12 秒"], [3_900_000, "1 h 5 min", "1 小時 5 分"]] as const)("%i", (ms, en, zh) => {
    expect(formatDuration(ms, { style: "exact", lang: "en" })).toBe(en);
    expect(formatDuration(ms, { style: "exact", lang: "zh-Hant" })).toBe(zh);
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
