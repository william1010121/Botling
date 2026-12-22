// A bot row's time in the phone's bot list (docs/remote-v1.md): the time today, "yesterday", the weekday within a week,
// else month/day.

const DAY = 24 * 60 * 60_000;

export function rowTime(at: string | null | undefined, now: number, zh: boolean): string {
  const when = at ? new Date(at) : null;
  if (!when || Number.isNaN(when.getTime())) return "";
  const midnight = (date: Date) => new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();
  const days = Math.round((midnight(new Date(now)) - midnight(when)) / DAY);
  if (days <= 0) return clock(when.getTime());
  if (days === 1) return zh ? "昨天" : "Yesterday";
  if (days < 7) return (zh ? ["週日", "週一", "週二", "週三", "週四", "週五", "週六"] : ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"])[when.getDay()]!;
  return `${when.getMonth() + 1}/${when.getDate()}`;
}

/** "9:40". */
export function clock(at: number): string {
  const when = new Date(at);
  return `${when.getHours()}:${String(when.getMinutes()).padStart(2, "0")}`;
}
