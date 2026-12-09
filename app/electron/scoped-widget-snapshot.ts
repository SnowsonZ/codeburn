import { stat } from 'node:fs/promises'
import path from 'node:path'
import { atomicWriteSecureFile, readSecureFile } from './quota/security'
import type { QuotaProvider } from './quota/types'
import { WIDGET_AGENTS, WIDGET_EXTENSION_ID, completeQuota, reportWidgetDiagnostic, type WidgetDiagnostic } from './widget-snapshot'

export type WidgetUsageSelection = { scope: 'local' | 'combined'; provider: string }
const scopedAgents = [...WIDGET_AGENTS, 'other'] as const
const snapshotLimit = 32 * 1024
const validCount = (n: unknown): n is number => Number.isSafeInteger(n) && (n as number) >= 0
const calendarKey = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
const iso = (s: unknown): s is string => typeof s === 'string' && Number.isFinite(Date.parse(s))
const keyFor = (s: WidgetUsageSelection) => `${s.scope}:${s.provider}`

export function parseUsageSelection(value: unknown): WidgetUsageSelection | undefined {
  const s = value as WidgetUsageSelection | undefined
  if (!s || (s.scope !== 'local' && s.scope !== 'combined') || typeof s.provider !== 'string' || !/^[a-zA-Z0-9_.-]{1,80}$/.test(s.provider)) return undefined
  return { scope: s.scope, provider: s.provider }
}

export function makeScopedWidgetUsage(value: unknown, selected: WidgetUsageSelection, now: Date, zone: string) {
  const p = value as {
    usageReport?: { window: { version: number; from: string; to: string; timeZone: string; provider: string; asOf: string };
      coverage: string; providerDays: Array<{ date: string; provider: string; tokens: number; input: number; cached: number }> }
    history?: { daily?: Array<{ date: string; inputTokens: number; outputTokens: number; cacheReadTokens: number; cacheWriteTokens: number }> }
    combined?: { combined?: { includedCount?: number; deviceCount?: number; reachableCount?: number } }
  }
  const report = p?.usageReport, window = report?.window
  if (!window || window.version !== 1 || !iso(window.asOf) || Date.parse(window.asOf) > now.getTime()
    || !report || !['available', 'partial'].includes(report.coverage)
    || !Array.isArray(report.providerDays) || !Array.isArray(p.history?.daily)
    || window.provider !== selected.provider || window.timeZone !== zone || window.to !== calendarKey(now)) return null
  const dates = Array.from({ length: 7 }, (_, i) => calendarKey(new Date(now.getFullYear(), now.getMonth(), now.getDate() + i - 6, 12)))
  if (window.from !== dates[0]) return null
  const counts = new Map<string, number>()
  for (const d of p.history.daily) {
    const fields = [d.inputTokens, d.outputTokens, d.cacheReadTokens, d.cacheWriteTokens]
    if (!dates.includes(d.date) || !fields.every(validCount) || counts.has(d.date)) return null
    counts.set(d.date, fields.reduce((a, b) => a + b, 0))
  }
  const agents = scopedAgents.map(id => ({ id, tokens: 0, input: 0, cached: 0 }))
  const totals = new Map<string, number>()
  const seen = new Set<string>()
  for (const d of report.providerDays) {
    const key = `${d.date}\0${d.provider}`
    if (!dates.includes(d.date) || typeof d.provider !== 'string' || ![d.tokens, d.input, d.cached].every(validCount)
      || d.cached > d.input || d.input > d.tokens || seen.has(key)
      || (selected.provider !== 'all' && d.provider !== selected.provider)) return null
    seen.add(key)
    totals.set(d.date, (totals.get(d.date) ?? 0) + d.tokens)
    if (d.date !== window.to) continue
    const agent = agents.find(a => a.id === d.provider) ?? agents.at(-1)!
    agent.tokens += d.tokens; agent.input += d.input; agent.cached += d.cached
  }
  if (dates.some(d => !validCount(counts.get(d) ?? 0) || (counts.get(d) ?? 0) !== (totals.get(d) ?? 0))) return null
  const coverage = p.combined?.combined
  const included = selected.scope === 'local' ? 1 : coverage?.includedCount
  const devices = selected.scope === 'local' ? 1 : coverage?.deviceCount
  const reachable = selected.scope === 'local' ? 1 : coverage?.reachableCount
  if (!validCount(included) || !validCount(devices) || !validCount(reachable) || reachable < 1 || reachable > included || included > devices) return null
  return {
    version: 2 as const, day: window.to, updatedAt: window.asOf, timeZone: zone, ...selected,
    coverage: report.coverage, included, devices, reachable, agents,
    days: dates.map(day => ({ day, tokens: counts.get(day) ?? 0 })),
  }
}

export function startScopedWidgetSnapshots(home: string,
  readUsage: (args: string[], options: { priority: 'background'; signal: AbortSignal }) => Promise<unknown>,
  readQuota: (signal: AbortSignal) => Promise<QuotaProvider[]>,
  options: { selection: () => WidgetUsageSelection; now?: () => Date; timeZone?: () => string;
    cadenceMs?: number; timeoutMs?: number; diagnostic?: WidgetDiagnostic }): () => void {
  const container = path.join(home, 'Library', 'Containers', WIDGET_EXTENSION_ID, 'Data')
  const directory = path.join(container, 'Library', 'Application Support', 'CodeBurn Widgets')
  const now = options.now ?? (() => new Date())
  const zone = options.timeZone ?? (() => Intl.DateTimeFormat().resolvedOptions().timeZone)
  const cadence = options.cadenceMs ?? 300_000
  const diagnostic = options.diagnostic
  const active = new Map<string, AbortController>()
  const attempts = new Map<string, { selection: string; at: number }>()
  let stopped = false

  async function run(part: 'usage' | 'quota'): Promise<void> {
    if (stopped || active.has(part)) return
    const startedAt = now(), selection = options.selection(), localZone = zone()
    const key = part === 'usage' ? keyFor(selection) : 'account'
    const previous = attempts.get(part)
    if (previous?.selection === key && startedAt.getTime() - previous.at < cadence) return
    const controller = new AbortController()
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(options.timeoutMs ?? 900_000)])
    active.set(part, controller)
    let cancel: (() => void) | undefined
    const stage = part === 'usage' ? 'scoped-usage' : 'scoped-quota'
    let phase: 'container_unavailable' | 'failed' | 'write_failed' = 'container_unavailable'
    let obsolete = false
    try {
      if (!(await stat(container)).isDirectory()) {
        reportWidgetDiagnostic(diagnostic, { stage, result: phase })
        return
      }
      if (stopped) return
      phase = 'failed'
      attempts.set(part, { selection: key, at: startedAt.getTime() })
      const file = path.join(directory, `${part}-v2.json`)
      const task = part === 'usage'
        ? readUsage(['status', '--format', 'menubar-json', '--period', 'week', '--usage-report', '--scope', selection.scope,
          '--provider', selection.provider, '--no-optimize', '--no-timeline'], { priority: 'background', signal })
          .then(value => makeScopedWidgetUsage(value, selection, now(), localZone))
        : readQuota(signal).then(rows => {
          const quota = completeQuota(rows, now(), diagnostic)
          return quota ? { ...quota, version: 2 as const, scope: 'account-local' as const } : null
        })
      const result = await Promise.race([task, new Promise<never>((_, reject) => {
        cancel = () => reject(signal.reason)
        if (signal.aborted) cancel()
        else signal.addEventListener('abort', cancel, { once: true })
      })])
      if (!result || !iso(result.updatedAt)) {
        reportWidgetDiagnostic(diagnostic, { stage, result: 'invalid' })
        return
      }
      const text = JSON.stringify(result)
      if (Buffer.byteLength(text) > snapshotLimit) {
        reportWidgetDiagnostic(diagnostic, { stage, result: 'payload_too_large' })
        return
      }
      const previousFile = await readSecureFile(file, snapshotLimit).then(body => body && JSON.parse(body)).catch(() => null)
      if (iso(previousFile?.updatedAt) && Date.parse(previousFile.updatedAt) >= Date.parse(result.updatedAt)) return
      const fence = () => {
        signal.throwIfAborted()
        if (stopped || (part === 'usage' && (keyFor(options.selection()) !== key || zone() !== localZone || calendarKey(now()) !== calendarKey(startedAt)))) {
          obsolete = true
          throw new Error('Obsolete widget selection')
        }
      }
      fence()
      phase = 'write_failed'
      await atomicWriteSecureFile(file, text, fence)
      reportWidgetDiagnostic(diagnostic, { stage, result: 'written' })
    } catch (error) {
      if (!stopped) reportWidgetDiagnostic(diagnostic, { stage, result: obsolete ? 'obsolete' : signal.aborted ? 'deadline' : phase }, error)
    }
    finally {
      if (cancel) signal.removeEventListener('abort', cancel)
      controller.abort()
      active.delete(part)
    }
  }
  const tick = () => { void run('usage'); void run('quota') }
  tick()
  const timer = setInterval(tick, Math.min(30_000, cadence))
  timer.unref()
  return () => { stopped = true; clearInterval(timer); active.forEach(c => c.abort()) }
}
