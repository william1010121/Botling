const minuteMs = 60_000
const ranges = [[0, 59], [0, 23], [1, 31], [1, 12], [0, 7]] as const

function field(expression: string, low: number, high: number) {
  const values = new Set<number>()
  for (const part of expression.split(',')) {
    const match = /^(\*|\d+)(?:-(\d+))?(?:\/(\d+))?$/.exec(part)
    if (!match || (match[1] === '*' && match[2])) return
    const [, start, end, step] = match
    const from = start === '*' ? low : Number(start)
    const to = end ? Number(end) : start === '*' || step ? high : from
    const skip = step ? Number(step) : 1
    if (from < low || to > high || from > to || !Number.isSafeInteger(skip) || skip < 1) return
    for (let n = from; n <= to; n += skip) values.add(n)
  }
  return values
}

export function parseCron(expression: string) {
  const fields = expression.trim().split(/\s+/)
  if (fields.length !== ranges.length) return
  const [minutes, hours, days, months, weekdays] = ranges.map(([low, high], i) => field(fields[i], low, high))
  if (!minutes || !hours || !days || !months || !weekdays) return
  if (weekdays.has(7)) weekdays.add(0)
  const dayMatches = (day: number, weekday: number) => {
    if (fields[2] === '*') return weekdays.has(weekday)
    if (fields[4] === '*') return days.has(day)
    return days.has(day) || weekdays.has(weekday)
  }
  return { minutes, hours, months, dayMatches }
}

export function zoneFormatter(timeZone: string) {
  return new Intl.DateTimeFormat('en-US', {
    timeZone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit',
    minute: '2-digit', hourCycle: 'h23',
  })
}

function local(at: number, format: Intl.DateTimeFormat) {
  const parts = new Map(format.formatToParts(at).map(({ type, value }) => [type, Number(value)]))
  const year = parts.get('year')!
  const month = parts.get('month')!
  const day = parts.get('day')!
  return { year, month, day, hour: parts.get('hour')!, minute: parts.get('minute')! }
}

export function latestToday(cron: NonNullable<ReturnType<typeof parseCron>>,
  format: Intl.DateTimeFormat, now: number, since: number) {
  const today = local(now, format)
  const weekday = new Date(Date.UTC(today.year, today.month - 1, today.day)).getUTCDay()
  if (!cron.months.has(today.month) || !cron.dayMatches(today.day, weekday)) return
  // Scan real minutes through DST transitions. A skipped local time never matches.
  for (let at = Math.floor(now / minuteMs) * minuteMs, i = 0; at > since && i < 2_000; at -= minuteMs, i++) {
    const parts = local(at, format)
    if (parts.day !== today.day || parts.month !== today.month || parts.year !== today.year) return
    if (cron.hours.has(parts.hour) && cron.minutes.has(parts.minute)) return at
  }
}
