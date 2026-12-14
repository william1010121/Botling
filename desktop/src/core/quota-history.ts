// The account quota readings over time, for the Resource dispatch tab's burn line (B2 chart 6): one point per minute
// at most, only when the used share changed, and only for the window now running (a reset clears it). Kept in
// <core>/quota-history.json next to rate-limits.json, so a restart keeps the current window's line. Times are ms since 1970.
import { join } from "node:path";
import { z } from "zod";
import { stateFile, type StateFile } from "./state-file";

/** Points kept per window: a 5-hour window at one a minute is 300; a weekly one records only changes. */
export const QUOTA_POINTS_KEPT = 400;
/** Windows kept: Claude's and Codex's 5-hour and weekly, and a few Antigravity buckets. */
export const QUOTA_WINDOWS_KEPT = 12;
const MINUTE = 60_000;
/** A reset time that moves by more than this is a new window (the providers' times are stable within one). */
const RESET_MOVED = 5 * MINUTE;
const MAX_BYTES = 512 * 1024;

const Point = z.strictObject({ at: z.number().finite(), used: z.number().min(0).max(1) });
const Series = z.strictObject({ key: z.string().min(1).max(120), resetsAt: z.number().finite().nullable(), points: z.array(Point).max(QUOTA_POINTS_KEPT) });
const HistoryFile = z.strictObject({ version: z.literal(1), windows: z.array(Series).max(QUOTA_WINDOWS_KEPT) });
export type QuotaSeries = z.infer<typeof Series>;

/** One reading of one window: 0…1 used, and when it starts over (ms; null: not reported). */
export interface QuotaReading { used: number; resetsAt: number | null }

export class QuotaHistory {
  private readonly file: StateFile<z.infer<typeof HistoryFile>>;
  private readonly windows = new Map<string, QuotaSeries>();

  constructor(dir: string) {
    this.file = stateFile({ path: join(dir, "quota-history.json"), schema: HistoryFile, fallback: () => ({ version: 1 as const, windows: [] }),
      onCorrupt: "fallback", maxBytes: MAX_BYTES });
    for (const series of this.file.read().windows) this.windows.set(series.key, series);
  }

  /** Records a reading; true when the history changed (and was saved). */
  note(key: string, reading: QuotaReading, at = Date.now()): boolean {
    if (!key || key.length > 120 || !Number.isFinite(reading.used) || !Number.isFinite(at)) return false;
    const used = Math.min(Math.max(reading.used, 0), 1);
    const resetsAt = reading.resetsAt !== null && Number.isFinite(reading.resetsAt) ? reading.resetsAt : null;
    let series = this.windows.get(key);
    const last = series?.points.at(-1);
    // A new window: its reset time moved, or the used share fell back (it only grows within one window). A window whose
    // reset passed with no new reading is left for the reader to drop (the tab ignores a series past its reset).
    const fresh = !series || !last
      || (resetsAt !== null && series.resetsAt !== null && Math.abs(resetsAt - series.resetsAt) > RESET_MOVED)
      || used < last.used - 0.02;
    if (!series || fresh) {
      // Full: the window read longest ago makes room (a provider's renamed bucket must not lock a new window out for good).
      if (!series && this.windows.size >= QUOTA_WINDOWS_KEPT) {
        const stalest = [...this.windows.values()].reduce((a, b) => (a.points.at(-1)?.at ?? 0) <= (b.points.at(-1)?.at ?? 0) ? a : b);
        if ((stalest.points.at(-1)?.at ?? 0) >= at) return false;
        this.windows.delete(stalest.key);
      }
      series = { key, resetsAt, points: [{ at, used }] };
      this.windows.set(key, series);
      this.save();
      return true;
    }
    const learned = resetsAt !== null && series.resetsAt === null;
    if (learned) series.resetsAt = resetsAt;
    if (last!.used === used) {
      if (learned) this.save();
      return learned;
    }
    // At most one point per minute: a newer reading in the same minute replaces it.
    if (Math.floor(last!.at / MINUTE) === Math.floor(at / MINUTE)) series.points[series.points.length - 1] = { at, used };
    else series.points.push({ at, used });
    if (series.points.length > QUOTA_POINTS_KEPT) series.points.splice(0, series.points.length - QUOTA_POINTS_KEPT);
    this.save();
    return true;
  }

  /** The windows, each with its points oldest first (copies). */
  view(): QuotaSeries[] {
    return [...this.windows.values()].map((series) => ({ key: series.key, resetsAt: series.resetsAt, points: series.points.map((point) => ({ ...point })) }));
  }

  private save() {
    try { this.file.write({ version: 1, windows: [...this.windows.values()] }); } catch { /* best effort, as the rate-limit files */ }
  }
}
