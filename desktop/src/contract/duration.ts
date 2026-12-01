// How long something took or has run, in words. One home for the small helpers the rail and the workers panel each
// had; every style keeps the strings its old helper produced.

/**
 * - `short`: floored, "<1m", "38m", "2h 5m", "2h", "3d" (the rail's peek card; always English, as it was).
 * - `rounded`: rounded to the minute, "4m", "2h 5m" / "4 分", "2 小時 5 分" (workers panel, rail workers).
 * - `exact`: seconds-level, floored, "45 sec", "3 min 12 sec", "1 h 5 min" / "45 秒", "3 分 12 秒", "1 小時 5 分" (the page's background tasks).
 */
export type DurationStyle = "short" | "rounded" | "exact";

export type DurationFormat = {
  style: DurationStyle;
  /** `zh-Hant` gives Traditional Chinese; anything else (or none) is English. `short` ignores it. */
  lang?: string | null;
};

export function formatDuration(ms: number, { style, lang }: DurationFormat): string {
  const zh = lang === "zh-Hant";
  if (style === "short") {
    const minutes = Math.floor(ms / 60_000);
    if (minutes < 1) return "<1m";
    if (minutes < 60) return `${minutes}m`;
    const hours = Math.floor(minutes / 60);
    if (hours < 24) return minutes % 60 ? `${hours}h ${minutes % 60}m` : `${hours}h`;
    return `${Math.floor(hours / 24)}d`;
  }
  if (style === "exact") {
    const seconds = Math.max(0, Math.floor(ms / 1000));
    const h = Math.floor(seconds / 3600);
    const m = Math.floor((seconds % 3600) / 60);
    if (h > 0) return zh ? `${h} 小時 ${m} 分` : `${h} h ${m} min`;
    if (m > 0) return zh ? `${m} 分 ${seconds % 60} 秒` : `${m} min ${seconds % 60} sec`;
    return zh ? `${seconds} 秒` : `${seconds} sec`;
  }
  const minutes = Math.max(0, Math.round(ms / 60_000));
  if (minutes < 60) return zh ? `${minutes} 分` : `${minutes}m`;
  return zh ? `${Math.floor(minutes / 60)} 小時 ${minutes % 60} 分` : `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
}
