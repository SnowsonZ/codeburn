import { UsageQueryError, parsePeriodOrThrow } from '../cli-date.js'

// The same contract is sent to every peer. No receiving process is allowed to
// infer a different `today`, filter, or midnight from its own clock/timezone.
export type ReportWindow = {
  version: 1
  timeZone: string
  provider: string
  includeGateway: boolean
  from: string
  to: string
  asOf: string
  start: string
  endExclusive: string
}

const DAY_MS = 86_400_000
const dateRe = /^\d{4}-\d{2}-\d{2}$/
const instantRe = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/
const formatters = new Map<string, Intl.DateTimeFormat>()

function invalid(message: string): never { throw new UsageQueryError(message) }

function dayMillis(date: string): number {
  if (!dateRe.test(date)) invalid('Expected a reporting date in YYYY-MM-DD format')
  const ms = Date.parse(`${date}T00:00:00.000Z`)
  if (!Number.isFinite(ms) || new Date(ms).toISOString().slice(0, 10) !== date) invalid('Invalid reporting date')
  return ms
}

export function dayInZone(instant: Date | number, timeZone: string): string {
  let format = formatters.get(timeZone)
  if (!format) {
    try { format = new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }) }
    catch { return invalid('Invalid reporting time zone') }
    if (formatters.size >= 32) formatters.clear()
    formatters.set(timeZone, format)
  }
  const parts = format.formatToParts(instant)
  return ['year', 'month', 'day'].map(k => parts.find(p => p.type === k)!.value.padStart(k === 'year' ? 4 : 2, '0')).join('-')
}

export function shiftReportingDate(day: string, count: number): string {
  return new Date(dayMillis(day) + count * DAY_MS).toISOString().slice(0, 10)
}

// Find the first instant of the civil date, including DST offsets and dates
// with a shifted midnight. A skipped civil date correctly has length zero.
export function startOfReportingDate(day: string, timeZone: string): number {
  const guess = dayMillis(day)
  let lo = guess - 2 * DAY_MS, hi = guess + 2 * DAY_MS
  while (lo < hi) {
    const mid = lo + Math.floor((hi - lo) / 2)
    if (dayInZone(mid, timeZone) < day) lo = mid + 1
    else hi = mid
  }
  return lo
}

export function createReportWindow(input: { period?: string; day?: string; from?: string; to?: string; provider?: string; includeGateway?: boolean },
  now = new Date(), timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone): ReportWindow {
  const today = dayInZone(now, timeZone)
  let from: string, to: string
  if (input.day) {
    from = to = input.day === 'today' ? today : input.day === 'yesterday' ? shiftReportingDate(today, -1) : input.day
  } else if (input.from || input.to) {
    from = input.from ?? shiftReportingDate(today, -186)
    to = input.to ?? today
  } else {
    to = today
    switch (parsePeriodOrThrow(input.period ?? 'today')) {
      case 'today': from = to; break
      case 'week': from = shiftReportingDate(to, -6); break
      case '30days': from = shiftReportingDate(to, -29); break
      case 'month': from = `${to.slice(0, 7)}-01`; break
      case 'all': {
        const date = new Date(dayMillis(`${to.slice(0, 7)}-01`))
        date.setUTCMonth(date.getUTCMonth() - 5)
        from = date.toISOString().slice(0, 10)
        break
      }
      case 'lifetime': from = '1970-01-01'; break
    }
  }
  dayMillis(from); dayMillis(to)
  if (from > to) invalid('Reporting window starts after it ends')
  const start = startOfReportingDate(from, timeZone)
  const close = startOfReportingDate(shiftReportingDate(to, 1), timeZone)
  const end = Math.max(start, Math.min(close, now.getTime() + 1))
  return { version: 1, timeZone, provider: input.provider ?? 'all', includeGateway: input.includeGateway === true, from, to, asOf: now.toISOString(),
    start: new Date(start).toISOString(), endExclusive: new Date(end).toISOString() }
}

export function reportWindowKey(w: ReportWindow): string {
  return JSON.stringify([w.version, w.timeZone, w.provider, w.includeGateway, w.from, w.to, w.start])
}

export function sameReportWindow(a: ReportWindow, b: ReportWindow): boolean {
  return reportWindowKey(a) === reportWindowKey(b) && a.asOf === b.asOf && a.endExclusive === b.endExclusive
}

export function parseReportQuery(input: string): ReportWindow {
  try {
    const w = JSON.parse(input) as ReportWindow
    if (w?.version !== 1 || typeof w.timeZone !== 'string' || w.timeZone.length > 80
      || typeof w.provider !== 'string' || !/^[a-zA-Z0-9_.-]{1,80}$/.test(w.provider)
      || typeof w.includeGateway !== 'boolean' || !instantRe.test(w.asOf)) invalid('Invalid reporting window')
    const expected = createReportWindow({ from: w.from, to: w.to, provider: w.provider, includeGateway: w.includeGateway }, new Date(w.asOf), w.timeZone)
    if (!sameReportWindow(w, expected)) invalid('Reporting window boundaries do not match')
    return expected
  } catch { return invalid('Invalid reporting window') }
}
