import { readdir, readFile, stat } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { atomicWriteSecureFile, readSecureFile } from './quota/security'
import type { QuotaProvider, QuotaWindow } from './quota/types'

export const WIDGET_EXTENSION_ID = 'local.codeburn.bigmodel.widgets'
export const WIDGET_AGENTS = ['codex', 'zcode', 'antigravity'] as const
export const WIDGET_QUOTA_AGENTS = ['codex', 'zcode'] as const
const PROBE_INTERVAL_MS = 30_000
const SNAPSHOT_INTERVAL_MS = 5 * 60_000
const ROUND_TIMEOUT_MS = 15 * 60_000
const USAGE_RETRY_DELAYS_MS = [3_000, 10_000] as const
export const MAX_SNAPSHOT_BYTES = 256 * 1024
// Internal marker: a native keychain operation is still awaiting completion.
export const WIDGET_KEYCHAIN_PENDING = Symbol('widget-keychain-pending')
export type PendingWidgetQuota = QuotaProvider & { [WIDGET_KEYCHAIN_PENDING]: true }

type Agent = typeof WIDGET_AGENTS[number]
type ObjectFields = Record<string, unknown>
type WidgetCounts = { tokens: number | null; input: number | null; cached: number | null }

export type WidgetUsageRecord = {
  day: string
  deviceId: string
  accountId: string
  agent: Agent
  tokens: number
  input: number
  cached: number
}

export type WidgetDeviceMeta = {
  id: string
  name: string
  online: boolean
  lastSyncAt?: string
}

export type WidgetAccountMeta = {
  id: string
  provider: string
  label: string
}

export type WidgetQuotaEntry = {
  agent: Agent
  accountId: string
  accountLabel: string
  deviceId: string
  deviceName?: string
  deviceIds?: string[]
  updatedAt: string
  stale?: true
  planLabel?: string | null
  windows: QuotaWindow[]
}

export type WidgetUsage = {
  day: string
  updatedAt: string
  records?: WidgetUsageRecord[]
  agents: Array<WidgetCounts & { id: Agent }>
  days: Array<{ day: string; tokens: number | null }>
}

export type WidgetQuota = {
  updatedAt: string
  entries?: WidgetQuotaEntry[]
  agents: Array<{ id: Agent; windows: QuotaWindow[]; stale?: true }>
}

export type WidgetSnapshotV2 = {
  version: 2
  updatedAt: string
  devices: WidgetDeviceMeta[]
  accounts: WidgetAccountMeta[]
  usage: WidgetUsage & { records: WidgetUsageRecord[] }
  quota: WidgetQuota & { entries: WidgetQuotaEntry[] }
}

type UsageReader = (args: string[], options: { priority: 'background'; signal: AbortSignal; extraEnv?: NodeJS.ProcessEnv }) => Promise<unknown>
type QuotaReader = (signal: AbortSignal) => Promise<QuotaProvider[]>
type DiagnosticReason =
  | { stage: 'startup'; result: 'started' | 'unsupported' | 'extension_missing' }
  | { stage: 'container'; result: 'ready' | 'unavailable' }
  | { stage: 'usage'; result: 'failed' | 'incomplete'; provider: Agent }
  | { stage: 'round'; result: 'deadline' | 'payload_too_large' }
  | { stage: 'fence'; result: 'stale' }
  | { stage: 'quota'; result: 'deadline' | 'invalid_providers' }
  | { stage: 'quota'; result: 'started' | 'backoff' | 'in_flight' | 'fresh' | 'disconnected' | 'not_fresh' |
        'failed' | 'no_usable_windows' | 'invalid_windows' | 'validation_collision'; provider: Agent }
  | { stage: 'write'; result: 'success' | 'failed' }
const DIAGNOSTIC_ERRNOS = ['ENOENT', 'ENOTDIR', 'EACCES', 'EPERM', 'EEXIST', 'EISDIR', 'ENOSPC', 'EROFS', 'EIO'] as const
type DiagnosticErrno = typeof DIAGNOSTIC_ERRNOS[number]
export type WidgetDiagnostic = (reason: DiagnosticReason & { errno?: DiagnosticErrno }) => void | Promise<void>

export function reportWidgetDiagnostic(sink: WidgetDiagnostic | undefined, reason: DiagnosticReason, error?: unknown): void {
  if (!sink) return
  let errno: DiagnosticErrno | undefined
  try {
    const code = (error as NodeJS.ErrnoException | undefined)?.code
    errno = DIAGNOSTIC_ERRNOS.find(value => value === code)
  } catch { /* A hostile error accessor supplies no errno. */ }
  try {
    const completion = sink(errno ? { ...reason, errno } : reason)
    if (completion) void completion.catch(() => {})
  } catch { /* Diagnostics must never fail a widget round. */ }
}

function object(value: unknown): ObjectFields | null {
  return value !== null && typeof value === 'object' ? value as ObjectFields : null
}

function isWidgetAgent(value: string): value is Agent {
  return (WIDGET_AGENTS as readonly string[]).includes(value)
}

function dayKey(date: Date): string {
  return [date.getFullYear(), date.getMonth() + 1, date.getDate()]
    .map(value => String(value).padStart(2, '0')).join('-')
}

function weekDays(now: Date): string[] {
  return Array.from({ length: 7 }, (_, index) =>
    dayKey(new Date(now.getFullYear(), now.getMonth(), now.getDate() - (6 - index), 12)))
}

function reportDays(report: unknown): Map<string, ObjectFields> | null {
  const fields = object(report)
  const daily = object(fields?.history)?.daily
  if (!Array.isArray(daily) || fields?.stale === true || object(fields?.hydration)?.complete === false) return null

  const days = new Map<string, ObjectFields>()
  for (const entry of daily) {
    const row = object(entry)
    if (!row || typeof row.date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(row.date) ||
      !Number.isFinite(Date.parse(row.date)) || new Date(row.date).toISOString().slice(0, 10) !== row.date ||
      days.has(row.date)) return null
    days.set(row.date, row)
  }
  return days
}

function countsFor(row: ObjectFields | undefined): WidgetCounts {
  if (!row) return { tokens: 0, input: 0, cached: 0 }
  const { inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens } = row
  if (typeof inputTokens !== 'number' || typeof outputTokens !== 'number' ||
    typeof cacheReadTokens !== 'number' || typeof cacheWriteTokens !== 'number' ||
    ![inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens].every(value => Number.isSafeInteger(value) && value >= 0)) {
    return { tokens: null, input: null, cached: null }
  }
  const input = inputTokens + cacheReadTokens + cacheWriteTokens
  const tokens = input + outputTokens
  if (!Number.isSafeInteger(input) || !Number.isSafeInteger(tokens)) {
    return { tokens: null, input: null, cached: null }
  }
  return { tokens, input, cached: cacheReadTokens }
}

export function makeWidgetUsage(reports: readonly unknown[], now: Date): WidgetUsage | null {
  if (reports.length !== WIDGET_AGENTS.length) return null
  const maps = reports.map(reportDays)
  if (maps.some(map => map === null)) return null
  const day = dayKey(now)
  return {
    day,
    updatedAt: now.toISOString(),
    agents: WIDGET_AGENTS.map((id, index) => ({ id, ...countsFor(maps[index]?.get(day)) })),
    days: weekDays(now).map(date => {
      const values = maps.map(map => countsFor(map?.get(date)).tokens)
      const total = values.reduce<number>((sum, value) => sum + (value ?? 0), 0)
      return { day: date, tokens: values.some(value => value === null) || !Number.isSafeInteger(total) ? null : total }
    }),
  }
}

export function makeWidgetQuota(rows: readonly QuotaProvider[], now: Date, previous?: WidgetQuota | null): WidgetQuota {
  const ids = rows.some(row => row.provider === 'antigravity' && row.source === 'antigravity-cli'
    && row.connection === 'connected' && !row.rateLimited) ? WIDGET_AGENTS : WIDGET_QUOTA_AGENTS
  return {
    updatedAt: now.toISOString(),
    agents: ids.map(id => {
      const row = rows.find(entry => entry.provider === id)
      const retrying = row?.connection === 'transientFailure' || row?.connection === 'stale'
      const reported = row && (row.connection === 'connected' || retrying)
        ? [row.primary, ...row.details].filter((window): window is QuotaWindow => Boolean(window))
        : []
      const last = Array.isArray(previous?.agents) ? previous.agents.find(agent => agent?.id === id)?.windows : undefined
      // After an app restart, the provider service may have no retained copy.
      // Reuse the widget's last snapshot only for a temporary failure.
      const source = retrying && reported.length === 0 && Array.isArray(last) ? last : reported
      const valid = source.filter(window => window && typeof window.label === 'string'
        && Number.isFinite(window.percent) && window.percent >= 0 && window.percent <= 1)
      const unique = new Map(valid.map(window => [window.label, window]))
      const windows = [...unique.values()]
        .slice(0, id === 'antigravity' ? 24 : 2)
        .map(window => ({
          label: window.label.slice(0, 120),
          percent: window.percent,
          resetsAt: typeof window.resetsAt === 'string' ? window.resetsAt : null,
        }))
      return retrying && (windows.length > 0 || (row && WIDGET_KEYCHAIN_PENDING in row)) ? { id, windows, stale: true } : { id, windows }
    }),
  }
}

function dedupeQuotaEntries(entries: WidgetQuotaEntry[]): WidgetQuotaEntry[] {
  const byKey = new Map<string, { best: WidgetQuotaEntry; deviceIds: Set<string> }>()
  for (const entry of entries) {
    const key = `${entry.agent}\u0000${entry.accountId}`
    const entryDeviceIds = new Set<string>([
      ...(entry.deviceIds ?? []),
      ...(entry.deviceId ? [entry.deviceId] : []),
    ])
    const existing = byKey.get(key)
    if (!existing) {
      byKey.set(key, { best: entry, deviceIds: entryDeviceIds })
      continue
    }
    for (const id of entryDeviceIds) existing.deviceIds.add(id)
    const prev = existing.best
    const prevHealthy = !prev.stale && prev.windows.length > 0
    const nextHealthy = !entry.stale && entry.windows.length > 0
    if (nextHealthy && !prevHealthy) {
      existing.best = entry
      continue
    }
    if (prevHealthy && !nextHealthy) continue
    if (Date.parse(entry.updatedAt) >= Date.parse(prev.updatedAt)) {
      existing.best = entry
    }
  }
  return [...byKey.values()]
    .map(({ best, deviceIds }) => ({
      ...best,
      deviceIds: [...deviceIds].sort(),
    }))
    .sort((a, b) =>
      a.agent.localeCompare(b.agent) || a.accountLabel.localeCompare(b.accountLabel),
    )
}

type MirrorOverlay = {
  devices: WidgetDeviceMeta[]
  accounts: WidgetAccountMeta[]
  records: WidgetUsageRecord[]
  quotaEntries: WidgetQuotaEntry[]
}

async function readMirrorOverlay(mirrorsDir: string, windowDaySet: Set<string>, nowIso: string, day: string,
  zone: string, readUsage: UsageReader, signal: AbortSignal): Promise<MirrorOverlay> {
  const devices: WidgetDeviceMeta[] = []
  const accounts: WidgetAccountMeta[] = []
  const records: WidgetUsageRecord[] = []
  const quotaEntries: WidgetQuotaEntry[] = []
  let hasSessionShards = false

  try {
    const metaText = await readFile(path.join(mirrorsDir, 'devices-meta.json'), 'utf8')
    const meta = JSON.parse(metaText) as { devices?: Record<string, { id?: string; name?: string; online?: boolean; lastSyncAt?: string; accounts?: Array<{ id?: string; provider?: string; label?: string }> }> }
    const nowMs = Date.now()
    for (const dev of Object.values(meta.devices ?? {})) {
      if (!dev?.id) continue
      const lastMs = dev.lastSyncAt ? Date.parse(dev.lastSyncAt) : NaN
      const online = dev.online === true || (!Number.isNaN(lastMs) && nowMs - lastMs <= 10 * 60 * 1000)
      devices.push({ id: dev.id, name: dev.name || dev.id, online, ...(dev.lastSyncAt ? { lastSyncAt: dev.lastSyncAt } : {}) })
      for (const acc of dev.accounts ?? []) {
        if (acc?.id && acc.provider && isWidgetAgent(acc.provider)) {
          accounts.push({ id: acc.id, provider: acc.provider, label: acc.label || acc.id })
        }
      }
    }
  } catch { /* no mirrors-meta yet */ }

  let deviceDirs: string[] = []
  try {
    const entries = await readdir(mirrorsDir, { withFileTypes: true })
    deviceDirs = entries.filter(e => e.isDirectory()).map(e => e.name)
  } catch {
    return { devices, accounts, records, quotaEntries }
  }

  for (const deviceId of deviceDirs) {
    const devDir = path.join(mirrorsDir, deviceId)
    signal.throwIfAborted()
    try {
      const names = await readdir(path.join(devDir, 'sessions'))
      if (names.some(name => /^\d{4}-\d{2}\.json$/.test(name))) hasSessionShards = true
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
    // Read mirrored daily entries if present
    try {
      const dailyRaw = await readFile(path.join(devDir, 'daily.json'), 'utf8')
      type DailyTokenSlice = {
        inputTokens?: number
        outputTokens?: number
        cacheReadTokens?: number
        cacheWriteTokens?: number
        providers?: Record<string, { inputTokens?: number; outputTokens?: number; cacheReadTokens?: number; cacheWriteTokens?: number }>
      }
      const dailyEntries = JSON.parse(dailyRaw) as Array<{
        date?: string
        providers?: Record<string, DailyTokenSlice>
        byProvider?: Record<string, DailyTokenSlice>
        byAccount?: Record<string, DailyTokenSlice>
      }>
      const pushTokenSlice = (date: string, accountId: string, provider: string, s: DailyTokenSlice | undefined): boolean => {
        if (!isWidgetAgent(provider) || !s) return false
        const input = Math.max(0, Math.round((s.inputTokens ?? 0) + (s.cacheReadTokens ?? 0) + (s.cacheWriteTokens ?? 0)))
        const cached = Math.max(0, Math.round(s.cacheReadTokens ?? 0))
        const tokens = input + Math.max(0, Math.round(s.outputTokens ?? 0))
        if (tokens <= 0) return false
        records.push({ day: date, deviceId, accountId, agent: provider, tokens, input, cached: Math.min(cached, input) })
        return true
      }
      if (Array.isArray(dailyEntries)) {
        for (const entry of dailyEntries) {
          if (!entry?.date || !windowDaySet.has(entry.date)) continue
          const byAccount = entry.byAccount ?? {}
          const accountKeys = Object.keys(byAccount)
          const emittedProviders = new Set<string>()
          if (accountKeys.length > 0) {
            for (const key of accountKeys) {
              const s = byAccount[key]
              if (!s) continue
              if (s.providers && Object.keys(s.providers).length > 0) {
                for (const [provider, ps] of Object.entries(s.providers)) {
                  if (pushTokenSlice(entry.date, key, provider, ps)) emittedProviders.add(provider)
                }
              } else {
                const [provider, accountId] = key.includes(':') ? [key.split(':')[0]!, key] : [key, 'unattributed']
                if (pushTokenSlice(entry.date, accountId, provider, s)) emittedProviders.add(provider)
              }
            }
          }
          const providerMap = entry.providers ?? entry.byProvider ?? {}
          for (const [provider, s] of Object.entries(providerMap)) {
            if (!emittedProviders.has(provider)) {
              pushTokenSlice(entry.date, 'unattributed', provider, s)
            }
          }
        }
      }
    } catch { /* no daily.json */ }

    // Read mirrored quota snapshots if present
    try {
      const quotaRaw = await readFile(path.join(devDir, 'quota.json'), 'utf8')
      const list = JSON.parse(quotaRaw) as Array<{
        provider?: string
        accountId?: string
        accountLabel?: string
        deviceId?: string
        deviceName?: string
        deviceIds?: string[]
        updatedAt?: string
        connection?: string
        stale?: boolean
        planLabel?: string | null
        primary?: QuotaWindow | null
        details?: QuotaWindow[]
      }>
      if (Array.isArray(list)) {
        for (const q of list) {
          if (!q?.provider || !isWidgetAgent(q.provider)) continue
          const rawWindows = [...(q.primary ? [q.primary] : []), ...(Array.isArray(q.details) ? q.details : [])]
          const seen = new Set<string>()
          const windows = rawWindows
            .filter(w => w && typeof w.label === 'string' && w.label.trim() && Number.isFinite(w.percent) && !seen.has(w.label) && (seen.add(w.label), true))
            .slice(0, q.provider === 'antigravity' ? 24 : 2)
            .map(w => ({
              label: w.label.slice(0, 120),
              percent: w.percent > 1 ? Math.max(0, Math.min(1, w.percent / 100)) : Math.max(0, Math.min(1, w.percent)),
              resetsAt: typeof w.resetsAt === 'string' ? w.resetsAt : null,
            }))
          if (windows.length === 0) continue
          const accountId = q.accountId || 'default'
          const accountLabel = q.accountLabel || accountId
          const entryDeviceId = q.deviceId || deviceId
          const entryDeviceIds = Array.isArray(q.deviceIds) && q.deviceIds.length > 0
            ? [...new Set([...q.deviceIds, entryDeviceId])]
            : [entryDeviceId]
          accounts.push({ id: accountId, provider: q.provider, label: accountLabel })
          quotaEntries.push({
            agent: q.provider,
            accountId,
            accountLabel,
            deviceId: entryDeviceId,
            deviceIds: entryDeviceIds,
            ...(q.deviceName ? { deviceName: q.deviceName } : {}),
            updatedAt: q.updatedAt || nowIso,
            ...(q.stale || q.connection === 'stale' ? { stale: true as const } : {}),
            ...(q.planLabel !== undefined ? { planLabel: q.planLabel } : {}),
            windows,
          })
        }
      }
    } catch { /* no quota.json */ }
  }

  if (hasSessionShards) {
    const result = object(await readUsage(['_widget-mirror-today', '--timezone', zone], { priority: 'background', signal }))
    if (result?.day !== day || !Array.isArray(result.records)) throw new Error('Incomplete mirrored widget usage')
    const liveRecords: WidgetUsageRecord[] = []
    for (const value of result.records) {
      const row = object(value)
      if (!row || row.day !== day || typeof row.deviceId !== 'string' || !deviceDirs.includes(row.deviceId) ||
        typeof row.accountId !== 'string' || !row.accountId || typeof row.agent !== 'string' || !isWidgetAgent(row.agent) ||
        ![row.tokens, row.input, row.cached].every(n => typeof n === 'number' && Number.isSafeInteger(n) && n >= 0) ||
        (row.cached as number) > (row.input as number) || (row.input as number) > (row.tokens as number)) {
        throw new Error('Invalid mirrored widget usage')
      }
      liveRecords.push(row as WidgetUsageRecord)
    }
    const cell = (record: WidgetUsageRecord) => `${record.deviceId}\u0000${record.agent}`
    const totals = (rows: WidgetUsageRecord[]) => {
      const map = new Map<string, number>()
      for (const row of rows) map.set(cell(row), (map.get(cell(row)) ?? 0) + row.tokens)
      return map
    }
    const dailyTotals = totals(records.filter(row => row.day === day))
    const liveTotals = totals(liveRecords)
    const dailyToday = records.filter(row => row.day === day)
    const namedTotals = (rows: WidgetUsageRecord[]) => {
      const map = new Map<string, number>()
      for (const row of rows) if (row.accountId !== 'unattributed') {
        const key = `${cell(row)}\u0000${row.accountId}`
        map.set(key, (map.get(key) ?? 0) + row.tokens)
      }
      return map
    }
    const dailyNamed = namedTotals(dailyToday)
    const liveNamed = namedTotals(liveRecords)
    const useLive = new Set([...liveTotals].filter(([key, total]) =>
      total >= (dailyTotals.get(key) ?? 0) &&
      [...dailyNamed].every(([accountKey, amount]) => !accountKey.startsWith(`${key}\u0000`) || (liveNamed.get(accountKey) ?? 0) >= amount),
    ).map(([key]) => key))
    for (let i = records.length - 1; i >= 0; i--) {
      const row = records[i]!
      if (row.day === day && useLive.has(cell(row))) records.splice(i, 1)
    }
    for (const row of liveRecords) {
      if (useLive.has(cell(row))) {
        records.push(row)
        if (row.accountId !== 'unattributed' && !accounts.some(account => account.id === row.accountId && account.provider === row.agent)) {
          accounts.push({ id: row.accountId, provider: row.agent, label: row.accountId })
        }
      }
    }
  }

  return { devices, accounts, records, quotaEntries }
}

export function buildWidgetSnapshotV2(params: {
  reports: readonly unknown[]
  quotaRows: readonly QuotaProvider[]
  now: Date
  localDevice?: { id: string; name: string }
  mirrorOverlay?: MirrorOverlay
  diagnostic?: WidgetDiagnostic
}): WidgetSnapshotV2 | null {
  const { reports, quotaRows, now, diagnostic } = params
  const localUsage = makeWidgetUsage(reports, now)
  const localQuota = completeQuota(quotaRows, now, diagnostic)
  if (!localUsage || !localQuota || localUsage.days.some(value => value.tokens === null)) return null

  const updatedAt = now.toISOString()
  const day = dayKey(now)
  const days = weekDays(now)
  const localDeviceId = params.localDevice?.id ?? 'local'
  const localDeviceName = params.localDevice?.name ?? (os.hostname() || 'This Mac')

  const deviceMap = new Map<string, WidgetDeviceMeta>()
  deviceMap.set(localDeviceId, { id: localDeviceId, name: localDeviceName, online: true, lastSyncAt: updatedAt })
  const accountMap = new Map<string, WidgetAccountMeta>()

  const recordMap = new Map<string, WidgetUsageRecord>()
  const addRecord = (rec: WidgetUsageRecord) => {
    if (rec.tokens <= 0) return
    const key = `${rec.day}\u0000${rec.deviceId}\u0000${rec.accountId}\u0000${rec.agent}`
    const existing = recordMap.get(key)
    if (existing) {
      existing.tokens += rec.tokens
      existing.input += rec.input
      existing.cached += Math.min(rec.cached, rec.input)
    } else {
      recordMap.set(key, { ...rec, cached: Math.min(rec.cached, rec.input) })
    }
  }

  // Local usage records from the 3 provider reports across the 7-day window
  const reportMaps = reports.map(reportDays)
  for (let i = 0; i < WIDGET_AGENTS.length; i++) {
    const agent = WIDGET_AGENTS[i]!
    const map = reportMaps[i]
    if (!map) continue
    const matchedQuota = quotaRows.find(q => q.provider === agent && !(WIDGET_KEYCHAIN_PENDING in q))
    const accountId = matchedQuota?.accountId || 'unattributed'
    if (accountId !== 'unattributed') {
      accountMap.set(`${agent}\u0000${accountId}`, {
        id: accountId,
        provider: agent,
        label: matchedQuota?.accountLabel || accountId,
      })
    }
    for (const d of days) {
      const c = countsFor(map.get(d))
      if (c.tokens !== null && c.input !== null && c.cached !== null && c.tokens > 0) {
        addRecord({ day: d, deviceId: localDeviceId, accountId, agent, tokens: c.tokens, input: c.input, cached: c.cached })
      }
    }
  }

  // Local quota entries
  const allQuotaEntries: WidgetQuotaEntry[] = []
  for (const agentRow of localQuota.agents) {
    const matchingRows = quotaRows.filter(q => q.provider === agentRow.id)
    if (matchingRows.length === 1 && WIDGET_KEYCHAIN_PENDING in matchingRows[0]!) continue
    if (matchingRows.length <= 1) {
      const row = matchingRows[0]
      const accountId = row?.accountId || 'default'
      const accountLabel = row?.accountLabel || row?.planLabel || agentRow.id
      if (row?.accountId) {
        accountMap.set(`${agentRow.id}\u0000${accountId}`, { id: accountId, provider: agentRow.id, label: accountLabel })
      }
      allQuotaEntries.push({
        agent: agentRow.id,
        accountId,
        accountLabel,
        deviceId: row?.deviceId || localDeviceId,
        deviceName: row?.deviceName || localDeviceName,
        updatedAt: row?.updatedAt || updatedAt,
        ...(agentRow.stale ? { stale: true as const } : {}),
        ...(row?.planLabel !== undefined ? { planLabel: row.planLabel } : {}),
        windows: agentRow.windows,
      })
    } else {
      for (const row of matchingRows) {
        const accountId = row.accountId || 'default'
        const accountLabel = row.accountLabel || row.planLabel || accountId
        accountMap.set(`${agentRow.id}\u0000${accountId}`, { id: accountId, provider: agentRow.id, label: accountLabel })
        const rawWindows = [row.primary, ...row.details].filter((w): w is QuotaWindow => Boolean(w))
        const unique = new Map(rawWindows.map(w => [w.label, w]))
        allQuotaEntries.push({
          agent: agentRow.id,
          accountId,
          accountLabel,
          deviceId: row.deviceId || localDeviceId,
          deviceName: row.deviceName || localDeviceName,
          updatedAt: row.updatedAt || updatedAt,
          ...(row.connection === 'stale' ? { stale: true as const } : {}),
          ...(row.planLabel !== undefined ? { planLabel: row.planLabel } : {}),
          windows: [...unique.values()].slice(0, agentRow.id === 'antigravity' ? 24 : 2),
        })
      }
    }
  }

  // Merge mirror overlay (remote devices, records, accounts, quotas)
  const overlay = params.mirrorOverlay
  if (overlay) {
    for (const dev of overlay.devices) {
      if (dev.id !== localDeviceId) deviceMap.set(dev.id, dev)
    }
    for (const acc of overlay.accounts) {
      accountMap.set(`${acc.provider}\u0000${acc.id}`, acc)
    }
    for (const rec of overlay.records) {
      if (rec.deviceId !== localDeviceId) addRecord(rec)
    }
    for (const entry of overlay.quotaEntries) {
      allQuotaEntries.push(entry)
    }
  }

  const records = [...recordMap.values()].sort((a, b) =>
    a.day.localeCompare(b.day) ||
    a.deviceId.localeCompare(b.deviceId) ||
    a.accountId.localeCompare(b.accountId) ||
    a.agent.localeCompare(b.agent),
  )
  const entries = dedupeQuotaEntries(allQuotaEntries)

  // Recompute aggregate agents & days from all records (local + remote)
  const todayByAgent = new Map<Agent, { tokens: number; input: number; cached: number }>(
    WIDGET_AGENTS.map(id => [id, { tokens: 0, input: 0, cached: 0 }]),
  )
  const totalByDay = new Map<string, number>(days.map(d => [d, 0]))
  for (const rec of records) {
    if (totalByDay.has(rec.day)) {
      totalByDay.set(rec.day, (totalByDay.get(rec.day) ?? 0) + rec.tokens)
    }
    if (rec.day === day) {
      const agg = todayByAgent.get(rec.agent)
      if (agg) {
        agg.tokens += rec.tokens
        agg.input += rec.input
        agg.cached += rec.cached
      }
    }
  }

  // Keep legacy `quota.agents` aligned with deduped entries (preserving required order)
  const quotaAgentIds = entries.some(e => e.agent === 'antigravity') ? WIDGET_AGENTS : WIDGET_QUOTA_AGENTS
  const quotaAgents = quotaAgentIds.map(id => {
    const matching = entries.filter(e => e.agent === id)
    if (matching.length === 0) {
      const fallback = localQuota.agents.find(a => a.id === id)
      return fallback ?? { id, windows: [] as QuotaWindow[] }
    }
    const primary = matching[0]!
    return primary.stale ? { id, windows: primary.windows, stale: true as const } : { id, windows: primary.windows }
  })

  return {
    version: 2,
    updatedAt,
    devices: [...deviceMap.values()].sort((a, b) => a.name.localeCompare(b.name)),
    accounts: [...accountMap.values()].sort((a, b) => a.provider.localeCompare(b.provider) || a.label.localeCompare(b.label)),
    usage: {
      day,
      updatedAt,
      records,
      agents: WIDGET_AGENTS.map(id => ({ id, ...todayByAgent.get(id)! })),
      days: days.map(d => ({ day: d, tokens: totalByDay.get(d) ?? 0 })),
    },
    quota: {
      updatedAt,
      entries,
      agents: quotaAgents,
    },
  }
}

function invalidQuotaRow(row: QuotaProvider, diagnostic?: WidgetDiagnostic): boolean {
  const id = row.provider as Agent
  if (WIDGET_KEYCHAIN_PENDING in row && id === 'zcode' && row.connection === 'stale' && row.primary === null && Array.isArray(row.details) && row.details.length === 0) return false
  if ((id === 'antigravity') !== (row.source === 'antigravity-cli') || row.connection !== 'connected' || row.rateLimited) {
    const result = row.rateLimited ? 'backoff' : row.connection === 'disconnected' ? 'disconnected' : 'not_fresh'
    reportWidgetDiagnostic(diagnostic, { stage: 'quota', result, provider: id })
    return true
  }
  if (!Array.isArray(row.details)) {
    reportWidgetDiagnostic(diagnostic, { stage: 'quota', result: 'invalid_windows', provider: id })
    return true
  }
  const windows = row.primary === null ? row.details : [row.primary, ...row.details]
  if (windows.length === 0) {
    reportWidgetDiagnostic(diagnostic, { stage: 'quota', result: 'no_usable_windows', provider: id })
    return true
  }
  const byWireLabel = new Map<string, QuotaWindow>()
  const invalid = windows.some(window => {
    if (!window || typeof window.label !== 'string' || !window.label.trim() ||
      !Number.isFinite(window.percent) || window.percent < 0 || window.percent > 1 ||
      (window.resetsAt !== null && (typeof window.resetsAt !== 'string' || !Number.isFinite(Date.parse(window.resetsAt))))) {
      reportWidgetDiagnostic(diagnostic, { stage: 'quota', result: 'invalid_windows', provider: id })
      return true
    }
    const wireLabel = window.label.slice(0, 120)
    const previous = byWireLabel.get(wireLabel)
    byWireLabel.set(wireLabel, window)
    if (!wireLabel.trim()) {
      reportWidgetDiagnostic(diagnostic, { stage: 'quota', result: 'invalid_windows', provider: id })
      return true
    }
    const collision = Boolean(previous && (previous.label !== window.label ||
      previous.percent !== window.percent || previous.resetsAt !== window.resetsAt))
    if (collision) reportWidgetDiagnostic(diagnostic, { stage: 'quota', result: 'validation_collision', provider: id })
    return collision
  })
  if (invalid) return true
  if (byWireLabel.size <= (id === 'antigravity' ? 24 : 2)) return false
  reportWidgetDiagnostic(diagnostic, { stage: 'quota', result: 'invalid_windows', provider: id })
  return true
}

function completeQuota(rows: readonly QuotaProvider[], now: Date, diagnostic?: WidgetDiagnostic): WidgetQuota | null {
  const required = rows.filter(row => row?.provider !== 'antigravity')
  if (WIDGET_QUOTA_AGENTS.some(id => required.filter(row => row?.provider === id).length < 1)) {
    reportWidgetDiagnostic(diagnostic, { stage: 'quota', result: 'invalid_providers' })
    return null
  }
  if (required.some(row => !WIDGET_QUOTA_AGENTS.includes(row.provider as typeof WIDGET_QUOTA_AGENTS[number]) || invalidQuotaRow(row, diagnostic))) {
    return null
  }

  const optional = rows.filter(row => row?.provider === 'antigravity')
  const validOptional = optional.filter(row => !invalidQuotaRow(row, diagnostic))
  return makeWidgetQuota([...required, ...validOptional], now)
}

function recordedTime(value: unknown): number {
  const row = object(value)
  if (row?.version !== 1 && row?.version !== 2) return 0
  return Math.max(0, ...[row.updatedAt, object(row.usage)?.updatedAt, object(row.quota)?.updatedAt]
    .map(value => typeof value === 'string' ? Date.parse(value) : NaN).filter(Number.isFinite))
}

export function startWidgetSnapshots(home: string, readUsage: UsageReader, readQuota: QuotaReader,
  options: { timeoutMs?: number; cadenceMs?: number; now?: () => Date; elapsed?: () => number; timeZone?: () => string; diagnostic?: WidgetDiagnostic; mirrorsDir?: string; usageRetryDelaysMs?: readonly number[] } = {}): () => void {
  const container = path.join(home, 'Library', 'Containers', WIDGET_EXTENSION_ID, 'Data')
  const file = path.join(container, 'Library', 'Application Support', 'CodeBurn Widgets', 'snapshot.json')
  const mirrorsDir = options.mirrorsDir ?? path.join(home, '.cache', 'codeburn', 'mirrors')
  const timeoutMs = options.timeoutMs ?? ROUND_TIMEOUT_MS
  const cadenceMs = options.cadenceMs ?? SNAPSHOT_INTERVAL_MS
  const now = options.now ?? (() => new Date())
  const elapsed = options.elapsed ?? (() => performance.now())
  const timeZone = options.timeZone ?? (() => Intl.DateTimeFormat().resolvedOptions().timeZone)
  const diagnostic = options.diagnostic
  const usageRetryDelays = options.usageRetryDelaysMs ?? USAGE_RETRY_DELAYS_MS
  let lastAttempt: number | null = null
  let active: AbortController | null = null
  let stopped = false

  async function publish(): Promise<void> {
    if (active || stopped || (lastAttempt !== null && elapsed() - lastAttempt < cadenceMs)) return
    const controller = new AbortController()
    const signal = controller.signal
    active = controller
    let deadlineTimer: ReturnType<typeof setTimeout> | undefined
    let abortListener: (() => void) | undefined
    let timedOut = false
    try {
      const deadline = elapsed() + timeoutMs
      const cancel = new Promise<never>((_, reject) => {
        abortListener = () => reject(signal.reason)
        signal.addEventListener('abort', abortListener, { once: true })
        deadlineTimer = setTimeout(() => {
          timedOut = true
          controller.abort(new Error('Widget snapshot timed out'))
        }, timeoutMs)
        deadlineTimer.unref()
      })
      const isDirectory = await Promise.race([stat(container).then(info => info.isDirectory(), error => {
        if (!signal.aborted) reportWidgetDiagnostic(diagnostic, { stage: 'container', result: 'unavailable' }, error)
        return null
      }), cancel])
      if (stopped || isDirectory === null) return
      if (!isDirectory) {
        reportWidgetDiagnostic(diagnostic, { stage: 'container', result: 'unavailable' })
        return
      }
      reportWidgetDiagnostic(diagnostic, { stage: 'container', result: 'ready' })
      lastAttempt = elapsed()
      const startedAt = now()
      const day = dayKey(startedAt)
      const zone = timeZone()
      const windowDaySet = new Set(weekDays(startedAt))

      const [reports, quotaRows, previousTime, mirrorOverlay] = await Promise.race([
        Promise.all([
          (async () => {
            const reports: unknown[] = []
            for (const id of WIDGET_AGENTS) {
              let report: unknown
              for (let attempt = 0; ; attempt++) {
                signal.throwIfAborted()
                try {
                  report = await readUsage(
                    ['status', '--format', 'menubar-json', '--period', 'week', '--provider', id, '--no-optimize', '--no-timeline'],
                    { priority: 'background', signal, extraEnv: { CODEBURN_RECORDED_GIT_ORIGINS_ONLY: '1' } },
                  )
                } catch (error) {
                  if (!signal.aborted) reportWidgetDiagnostic(diagnostic, { stage: 'usage', result: 'failed', provider: id })
                  throw error
                }
                const days = reportDays(report)
                if (days && !weekDays(startedAt).some(date => countsFor(days.get(date)).tokens === null)) break
                if (!signal.aborted) reportWidgetDiagnostic(diagnostic, { stage: 'usage', result: 'incomplete', provider: id })
                const delay = usageRetryDelays[attempt]
                if (delay === undefined) throw new Error('Incomplete widget usage')
                await new Promise<void>((resolve, reject) => {
                  signal.throwIfAborted()
                  const timer = setTimeout(() => { signal.removeEventListener('abort', abort); resolve() }, delay)
                  const abort = () => { clearTimeout(timer); reject(signal.reason) }
                  signal.addEventListener('abort', abort, { once: true })
                })
              }
              reports.push(report)
            }
            return reports
          })(),
          Promise.resolve().then(() => readQuota(signal)).then(rows => {
            if (!completeQuota(rows, startedAt, signal.aborted ? undefined : diagnostic)) throw new Error('Incomplete widget quota')
            return rows
          }),
          readSecureFile(file, MAX_SNAPSHOT_BYTES).then(text => text ? recordedTime(JSON.parse(text)) : 0)
            .catch(() => 0),
          readMirrorOverlay(mirrorsDir, windowDaySet, startedAt.toISOString(), day, zone, readUsage, signal),
        ] as const),
        cancel,
      ])
      const commitAt = now()
      let fenced = false
      const assertCurrent = () => {
        const current = now()
        if (active !== controller || stopped || signal.aborted || (timedOut = elapsed() >= deadline) ||
          timeZone() !== zone || dayKey(current) !== day || current.getTime() < commitAt.getTime()) {
          fenced = true
          if (!timedOut) reportWidgetDiagnostic(diagnostic, { stage: 'fence', result: 'stale' })
          throw new Error('Obsolete widget snapshot')
        }
      }
      assertCurrent()
      if (commitAt.getTime() < startedAt.getTime() || commitAt.getTime() <= previousTime) {
        reportWidgetDiagnostic(diagnostic, { stage: 'fence', result: 'stale' })
        return
      }
      const snapshot = buildWidgetSnapshotV2({
        reports,
        quotaRows,
        now: commitAt,
        mirrorOverlay,
        diagnostic,
      })
      if (!snapshot) return
      const payload = JSON.stringify(snapshot)
      if (Buffer.byteLength(payload) > MAX_SNAPSHOT_BYTES) {
        reportWidgetDiagnostic(diagnostic, { stage: 'round', result: 'payload_too_large' })
        return
      }
      try {
        await atomicWriteSecureFile(file, payload, assertCurrent)
        reportWidgetDiagnostic(diagnostic, { stage: 'write', result: 'success' })
      } catch (error) {
        if (!fenced) reportWidgetDiagnostic(diagnostic, { stage: 'write', result: 'failed' }, error)
        throw error
      }
    } catch {
      if (timedOut) reportWidgetDiagnostic(diagnostic, { stage: 'round', result: 'deadline' })
      // A rejected, incomplete or overdue attempt never replaces a prior snapshot.
    } finally {
      if (deadlineTimer) clearTimeout(deadlineTimer)
      if (abortListener) signal.removeEventListener('abort', abortListener)
      controller.abort()
      active = null
    }
  }

  reportWidgetDiagnostic(diagnostic, { stage: 'startup', result: 'started' })
  void publish()
  const timer = setInterval(() => { void publish() }, Math.min(PROBE_INTERVAL_MS, cadenceMs))
  timer.unref()
  return () => { stopped = true; clearInterval(timer); active?.abort() }
}
