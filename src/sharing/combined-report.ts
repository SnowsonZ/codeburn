import type { DeviceAvailability, MenubarPayload } from '../menubar-json.js'
import { buildMenubarPayload } from '../menubar-json.js'
import { sessionCacheHitPercent } from '../sessions-report.js'
import { tokenKeys } from './exact-usage.js'
import type { ReportWindow } from './report-window.js'

export type ExactDeviceUsage = {
  id: string
  name: string
  local: boolean
  availability: DeviceAvailability
  payload?: MenubarPayload
  error?: string
}

function mergeRows<T>(rows: T[], key: (r: T) => string, merge: (a: T, b: T) => T): T[] {
  const map = new Map<string, T>()
  for (const row of rows) {
    const k = key(row), previous = map.get(k)
    map.set(k, previous ? merge(previous, row) : row)
  }
  return [...map.values()]
}

function countSum(a: number | undefined, b: number | undefined): number | undefined {
  return a !== undefined && b !== undefined ? a + b : undefined
}

export function combineExactReports(local: MenubarPayload, devices: ExactDeviceUsage[], window: ReportWindow): MenubarPayload | undefined {
  const reports = devices.flatMap(d => d.payload ? [d.payload] : [])
  if (!reports.length) return undefined
  const current = reports.map(p => p.current)
  const days = mergeRows(reports.flatMap(p => p.history.daily), d => d.date, (a, b) => ({
    date: a.date, cost: a.cost + b.cost, calls: a.calls + b.calls, savingsUSD: a.savingsUSD + b.savingsUSD,
    inputTokens: a.inputTokens + b.inputTokens, outputTokens: a.outputTokens + b.outputTokens,
    cacheReadTokens: a.cacheReadTokens + b.cacheReadTokens, cacheWriteTokens: a.cacheWriteTokens + b.cacheWriteTokens,
    topModels: mergeRows([...a.topModels, ...b.topModels], m => m.name, (x, y) => ({
      name: x.name, cost: x.cost + y.cost, calls: x.calls + y.calls, savingsUSD: x.savingsUSD + y.savingsUSD,
      inputTokens: x.inputTokens + y.inputTokens, outputTokens: x.outputTokens + y.outputTokens,
    })).sort((x, y) => y.cost - x.cost),
  })).sort((a, b) => a.date.localeCompare(b.date))
  const sum = (key: 'cost' | 'calls' | typeof tokenKeys[number]): number => current.reduce((acc, p) => acc + p[key], 0)
  const cost = sum('cost'), calls = sum('calls')
  const inputTokens = sum('inputTokens'), outputTokens = sum('outputTokens')
  const cacheReadTokens = sum('cacheReadTokens'), cacheWriteTokens = sum('cacheWriteTokens')
  const combined = buildMenubarPayload({ label: `${window.from} – ${window.to}`, cost, calls, savingsUSD: days.reduce((a, b) => a + b.savingsUSD, 0),
    sessions: 0, categories: [], models: [], inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens }, [], null)
  combined.generated = window.asOf
  combined.currency = local.currency
  combined.telemetrySnapshot = null
  combined.history.daily = days
  combined.usageReport = {
    window,
    coverage: devices.every(d => d.availability === 'fresh') ? 'available' : 'partial',
    providerDays: mergeRows(reports.flatMap(p => p.usageReport?.providerDays ?? []), p => `${p.date}\0${p.provider}`,
      (a, b) => ({ ...a, tokens: a.tokens + b.tokens, input: a.input + b.input, cached: a.cached + b.cached })),
  }
  combined.current.cacheHitPercent = sessionCacheHitPercent(inputTokens, cacheReadTokens, cacheWriteTokens) ?? 0
  combined.current.topModels = mergeRows(current.flatMap(p => p.topModels), m => m.name, (a, b) => ({
    name: a.name, cost: a.cost + b.cost, calls: a.calls + b.calls, savingsUSD: a.savingsUSD + b.savingsUSD,
    savingsBaselineModel: a.savingsBaselineModel === b.savingsBaselineModel ? a.savingsBaselineModel : '',
    estimatedCostUSD: countSum(a.estimatedCostUSD, b.estimatedCostUSD),
    ...Object.fromEntries(tokenKeys.map(k => [k, countSum(a[k], b[k])])),
  })).sort((a, b) => b.cost - a.cost)
  combined.current.topActivities = mergeRows(current.flatMap(p => p.topActivities), r => r.rawCategory ?? r.name, (a, b) => ({
    ...a, cost: a.cost + b.cost, savingsUSD: a.savingsUSD + b.savingsUSD, turns: a.turns + b.turns, oneShotRate: null,
  })).map(row => ({ ...row, oneShotRate: null })).sort((a, b) => b.cost - a.cost)
  combined.current.providerDetails = mergeRows(current.flatMap(p => p.providerDetails), r => r.id, (a, b) => ({
    id: a.id, label: a.label, cost: a.cost + b.cost, calls: a.calls + b.calls, hasUsage: a.hasUsage || b.hasUsage,
    inputTokens: countSum(a.inputTokens, b.inputTokens), outputTokens: countSum(a.outputTokens, b.outputTokens),
    cacheReadTokens: countSum(a.cacheReadTokens, b.cacheReadTokens),
  })).map(({ sessions: _sessions, sessionCountBasis: _basis, ...row }) => row).sort((a, b) => b.cost - a.cost)
  combined.current.providers = Object.fromEntries(combined.current.providerDetails.map(r => [r.label.toLowerCase(), r.cost]))
  combined.current.estimatedCostUSD = current.reduce((acc, p) => acc + (p.estimatedCostUSD ?? 0), 0)
  return combined
}
