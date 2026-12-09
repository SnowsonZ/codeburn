import { aggregateProjectsIntoDays, buildPeriodDataFromDays } from '../day-aggregator.js'
import { loadDailyCache } from '../daily-cache.js'
import { buildMenubarPayload, type MenubarPayload, type UsageReport } from '../menubar-json.js'
import { AGGREGATE_ONLY_PROVIDER, filterProjectsByDateRange, isSessionHydrationComplete, parseAllSessions } from '../parser.js'
import { allProviderNames, getAllProviders } from '../providers/index.js'
import { hasUnresolvedAntigravityHistory } from '../providers/antigravity.js'
import { addProviderSlice, dailyEntriesToHistory, excludeProviderFromDay, sliceDayToProvider, type ProviderSliceTotal } from '../usage-aggregator.js'
import { UsageQueryError } from '../cli-date.js'
import { dayInZone, sameReportWindow, shiftReportingDate, startOfReportingDate, type ReportWindow } from './report-window.js'
import { sanitizeForSharing } from './sanitize.js'

export const tokenKeys = ['inputTokens', 'outputTokens', 'cacheReadTokens', 'cacheWriteTokens'] as const
const totalKeys = ['cost', 'calls', ...tokenKeys] as const
export function usageTokens(row: Partial<Record<typeof tokenKeys[number], number>>): number {
  return tokenKeys.reduce((sum, key) => sum + (row[key] ?? 0), 0)
}

export async function buildExactUsage(window: ReportWindow): Promise<MenubarPayload> {
  const provider = window.provider
  if (provider !== 'all' && !allProviderNames().includes(provider)) throw new UsageQueryError('Unknown reporting provider')

  const start = new Date(window.start), cutoff = Date.parse(window.endExclusive)
  const range = { start, end: new Date(cutoff - 1) }
  const parsed = start.getTime() < cutoff ? await parseAllSessions(range, provider, { includeAggregateOnly: true }) : []
  const hydrationComplete = parsed.length === 0 && start.getTime() >= cutoff || isSessionHydrationComplete()
  // Parse/caches may have used a wider memoized range. Slice calls again at the
  // same half-open instants before bucketing them under the requested zone.
  const dates = new Map(aggregateProjectsIntoDays(filterProjectsByDateRange(parsed, range), iso => dayInZone(new Date(iso), window.timeZone))
    .map(d => [d.date, d]))
  const cache = await loadDailyCache()
  const zone = cache.tzKey ?? Intl.DateTimeFormat().resolvedOptions().timeZone
  const zoneMatches = cache.tzKey === window.timeZone
  const oldestCacheDate = shiftReportingDate(window.from, zoneMatches ? 0 : -1)
  const newestCacheDate = shiftReportingDate(window.to, zoneMatches ? 0 : 1)
  let partial = !hydrationComplete || ((provider === 'all' || provider === 'antigravity') && await hasUnresolvedAntigravityHistory())
  for (const day of cache.days) {
    // Check one neighboring date for a disagreeing zone; its midnight may be
    // inside the requested window. Historical aggregate-only data cannot be
    // relabeled across zones, even if all date strings look the same.
    if (day.date < oldestCacheDate || day.date > newestCacheDate) continue
    if (!zoneMatches) {
      if (day.carried || (dates.get(day.date)?.calls ?? 0) < day.calls) partial = true
      continue
    }
    if (startOfReportingDate(shiftReportingDate(day.date, 1), zone) > cutoff) continue
    const live = dates.get(day.date)
    // The durable day is a whole compatible bucket. Never add it to the live
    // one (which would double count); keep the richer one, as local reports do.
    const useCached = provider === 'all'
      ? (day.carried || !live || day.calls > live.calls)
      : !!day.providers[provider] && (day.carried || !live || day.providers[provider]!.calls > (live.providers[provider]?.calls ?? 0))
    if (useCached) dates.set(day.date, day)
  }
  const zoned = [...dates.values()].sort((a, b) => a.date.localeCompare(b.date))
  const selected = provider === 'all' ? zoned : zoned.map(d => sliceDayToProvider(d, provider))
  const excludeGateway = provider === 'all' && !window.includeGateway
  const daily = excludeGateway ? selected.map(day => excludeProviderFromDay(day, AGGREGATE_ONLY_PROVIDER)) : selected
  const labels = new Map((await getAllProviders()).map(p => [p.name, p.displayName]))
  const providers: Record<string, ProviderSliceTotal> = Object.create(null)
  const providerDays: UsageReport['providerDays'] = []
  for (const day of selected) for (const [id, slice] of Object.entries(day.providers)) {
    // Match the headline: policy-excluded gateway usage cannot reappear in
    // the widgets' “Other” group or the provider breakdown's sum.
    if (id === AGGREGATE_ONLY_PROVIDER && excludeGateway) continue
    addProviderSlice(providers, id, slice)
    providerDays.push({ date: day.date, provider: id, tokens: usageTokens(slice), input: (slice.inputTokens ?? 0) + (slice.cacheReadTokens ?? 0) + (slice.cacheWriteTokens ?? 0), cached: slice.cacheReadTokens ?? 0 })
  }
  const current = buildPeriodDataFromDays(daily, `${window.from} – ${window.to}`)
  const history = dailyEntriesToHistory(daily)
  const payload = buildMenubarPayload(current,
    Object.entries(providers).map(([name, d]) => ({ name, displayName: labels.get(name) ?? name, ...d })), null, history)
  // The reporting aggregate has an exact window, rather than the legacy
  // always-365-day history irrespective of the selected current total.
  payload.history.daily = history
  payload.usageReport = { window, coverage: partial ? 'partial' : 'available', providerDays }
  payload.generated = window.asOf
  // The exact protocol deliberately carries no project/session detail, user
  // file paths, skill/tool names, plugins, or quota data.
  payload.telemetrySnapshot = null
  return sanitizeForSharing(payload)
}

function isNumber(value: unknown): value is number { return typeof value === 'number' && Number.isFinite(value) && value >= 0 }

export function exactPayload(value: unknown, expected: ReportWindow): MenubarPayload | undefined {
  const p = value as MenubarPayload | undefined
  try {
    if (!p?.usageReport || !sameReportWindow(p.usageReport.window, expected)
      || !['available', 'partial'].includes(p.usageReport.coverage)
      || !totalKeys.every(k => isNumber(p.current?.[k]))
      || !Array.isArray(p.current.topActivities) || !Array.isArray(p.current.topModels)
      || !Array.isArray(p.current.providerDetails) || !Array.isArray(p.history?.daily)
      || !Array.isArray(p.usageReport.providerDays)) return undefined
    const days = new Set<string>()
    const covered = new Map<string, number>()
    for (const row of p.history.daily) {
      if (typeof row.date !== 'string' || row.date < expected.from || row.date > expected.to
        || days.has(row.date) || !totalKeys.every(k => isNumber(row[k])) || !Array.isArray(row.topModels)) return undefined
      days.add(row.date)
    }
    const providerDates = new Set<string>()
    for (const row of p.usageReport.providerDays) {
      if (typeof row.provider !== 'string' || typeof row.date !== 'string'
        || row.date < expected.from || row.date > expected.to || !isNumber(row.tokens) || !isNumber(row.input) || !isNumber(row.cached)
        || row.cached > row.input || row.input > row.tokens || (expected.provider !== 'all' && row.provider !== expected.provider)) return undefined
      const key = `${row.date}\0${row.provider}`
      if (providerDates.has(key) || (!days.has(row.date) && row.tokens > 0)) return undefined
      providerDates.add(key)
      covered.set(row.date, (covered.get(row.date) ?? 0) + row.tokens)
    }
    for (const [key, total] of Object.entries(Object.fromEntries(totalKeys.map(key => [key, p.history.daily.reduce((sum, row) => sum + row[key], 0)])))) {
      const reported = p.current[key as typeof totalKeys[number]]
      if (Math.abs(total - reported) > (key === 'cost' ? Math.max(1, total) * 1e-9 : 0)) return undefined
    }
    if (p.history.daily.some(row => usageTokens(row) !== (covered.get(row.date) ?? 0))) return undefined
    return p
  } catch { return undefined }
}
