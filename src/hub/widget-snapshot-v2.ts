import { inferSessionProvider } from '../session-output.js'
import { billableOutputTokens } from '../models.js'
import type { SessionSummary } from '../types.js'
import { dedupeQuotaSnapshots } from './quota-dedup.js'
import type { DeviceRegistration, QuotaSnapshotRecord, WidgetQuotaEntry } from './types.js'

export const WIDGET_AGENTS = ['codex', 'zcode', 'antigravity'] as const
export type WidgetAgentId = typeof WIDGET_AGENTS[number]

export type WidgetUsageRecord = {
  day: string
  deviceId: string
  accountId: string
  agent: WidgetAgentId
  tokens: number
  input: number
  cached: number
}

export type WidgetSnapshotV2 = {
  version: 2
  updatedAt: string
  devices: Array<{ id: string; name: string; online: boolean; lastSyncAt?: string }>
  accounts: Array<{ id: string; provider: string; label: string }>
  usage: {
    day: string
    updatedAt: string
    records: WidgetUsageRecord[]
    /** Pre-computed aggregate for backward compatibility & fast rendering */
    agents: Array<{ id: WidgetAgentId; tokens: number; input: number; cached: number }>
    days: Array<{ day: string; tokens: number }>
  }
  quota: {
    updatedAt: string
    entries: WidgetQuotaEntry[]
    /** Pre-computed per-agent rollup for legacy consumers */
    agents: Array<{ id: WidgetAgentId; stale: boolean; windows: Array<{ label: string; percent: number; resetsAt: string | null }> }>
  }
}

function isWidgetAgent(provider: string): provider is WidgetAgentId {
  return (WIDGET_AGENTS as readonly string[]).includes(provider)
}

function localDayString(date: Date): string {
  const y = date.getFullYear()
  const m = String(date.getMonth() + 1).padStart(2, '0')
  const d = String(date.getDate()).padStart(2, '0')
  return `${y}-${m}-${d}`
}

function timestampDay(...timestamps: Array<string | undefined>): string {
  for (const timestamp of timestamps) {
    if (!timestamp) continue
    const date = new Date(timestamp)
    if (Number.isFinite(date.getTime())) return localDayString(date)
  }
  return ''
}

function last7DayKeys(anchorDay: string): string[] {
  const [y, m, d] = anchorDay.split('-').map(Number)
  const base = new Date(y!, (m! - 1), d!)
  const out: string[] = []
  for (let i = 6; i >= 0; i--) {
    const dt = new Date(base.getFullYear(), base.getMonth(), base.getDate() - i)
    out.push(localDayString(dt))
  }
  return out
}

function clampPercent01(percent: number, unit?: 'fraction'): number {
  if (!Number.isFinite(percent)) return 0
  // Normalize 0..100 or 0..1 to 0..1 for widget compatibility
  const normalized = unit === 'fraction' ? percent : percent > 1 ? percent / 100 : percent
  return Math.max(0, Math.min(1, normalized))
}

export function buildWidgetSnapshotV2(params: {
  sessions: SessionSummary[]
  quotaSnapshots: QuotaSnapshotRecord[]
  devices: DeviceRegistration[]
  now?: Date
}): WidgetSnapshotV2 {
  const now = params.now ?? new Date()
  const updatedAt = now.toISOString()
  const today = localDayString(now)
  const windowDays = last7DayKeys(today)
  const windowDaySet = new Set(windowDays)

  const recordMap = new Map<string, WidgetUsageRecord>()
  const accountMap = new Map<string, { id: string; provider: string; label: string }>()
  const deviceMap = new Map<string, { id: string; name: string; online: boolean; lastSyncAt?: string }>()

  for (const dev of params.devices) {
    deviceMap.set(dev.id, {
      id: dev.id,
      name: dev.name,
      online: dev.online === true,
      ...(dev.lastSyncAt ? { lastSyncAt: dev.lastSyncAt } : {}),
    })
    for (const acc of dev.accounts ?? []) {
      if (isWidgetAgent(acc.provider)) {
        accountMap.set(`${acc.provider}\u0000${acc.id}`, {
          id: acc.id,
          provider: acc.provider,
          label: acc.label || acc.id,
        })
      }
    }
  }

  for (const session of params.sessions) {
    const inferred = inferSessionProvider(session)
    const provider = (session.turns?.length ?? 0) > 0 ? inferred : (session.account?.provider || inferred)
    const deviceId = session.device?.id ?? 'local'
    const deviceName = session.device?.name ?? deviceId
    if (!deviceMap.has(deviceId)) {
      deviceMap.set(deviceId, { id: deviceId, name: deviceName, online: true })
    }
    const accountId = session.account?.id ?? 'unattributed'
    const accountLabel = session.account?.label ?? accountId
    if (isWidgetAgent(provider) && accountId !== 'unattributed' && !accountMap.has(`${provider}\u0000${accountId}`)) {
      accountMap.set(`${provider}\u0000${accountId}`, { id: accountId, provider, label: accountLabel })
    }

    // Calls can cross midnight within a turn; use the same local zone as today.
    const turns = session.turns ?? []
    if (turns.length > 0) {
      for (const turn of turns) {
        for (const call of turn.assistantCalls ?? []) {
          const callProvider = call.provider
          if (!isWidgetAgent(callProvider)) continue
          const day = timestampDay(call.timestamp, turn.timestamp, session.lastTimestamp)
          if (!windowDaySet.has(day)) continue
          const callAccountId = call.account?.id ?? accountId
          if (callAccountId !== 'unattributed' && !accountMap.has(`${callProvider}\u0000${callAccountId}`)) {
            accountMap.set(`${callProvider}\u0000${callAccountId}`, { id: callAccountId, provider: callProvider, label: call.account?.label ?? accountLabel })
          }
          const input = Math.max(0, Math.round((call.usage.inputTokens ?? 0) + (call.usage.cacheReadInputTokens ?? 0) + (call.usage.cacheCreationInputTokens ?? 0)))
          const cached = Math.max(0, Math.round(call.usage.cacheReadInputTokens ?? call.usage.cachedInputTokens ?? 0))
          const output = Math.max(0, Math.round(billableOutputTokens(callProvider, call.usage.outputTokens ?? 0, call.usage.reasoningTokens ?? 0)))
          const tokens = input + output
          if (tokens <= 0) continue
          const key = `${day}\u0000${deviceId}\u0000${callAccountId}\u0000${callProvider}`
          const rec = recordMap.get(key) ?? {
            day,
            deviceId,
            accountId: callAccountId,
            agent: callProvider,
            tokens: 0,
            input: 0,
            cached: 0,
          }
          rec.tokens += tokens
          rec.input += input
          rec.cached += Math.min(cached, input)
          recordMap.set(key, rec)
        }
      }
    } else {
      if (!isWidgetAgent(provider)) continue
      const day = timestampDay(session.lastTimestamp, session.firstTimestamp)
      if (windowDaySet.has(day)) {
        const input = Math.max(0, Math.round(session.totalInputTokens + session.totalCacheReadTokens + session.totalCacheWriteTokens))
        const cached = Math.max(0, Math.round(session.totalCacheReadTokens))
        const tokens = input + Math.max(0, Math.round(billableOutputTokens(provider, session.totalOutputTokens ?? 0, session.totalReasoningTokens ?? 0)))
        if (tokens > 0) {
          const key = `${day}\u0000${deviceId}\u0000${accountId}\u0000${provider}`
          const rec = recordMap.get(key) ?? {
            day,
            deviceId,
            accountId,
            agent: provider,
            tokens: 0,
            input: 0,
            cached: 0,
          }
          rec.tokens += tokens
          rec.input += input
          rec.cached += Math.min(cached, input)
          recordMap.set(key, rec)
        }
      }
    }
  }

  const dedupedQuota = dedupeQuotaSnapshots(params.quotaSnapshots).filter(q => isWidgetAgent(q.provider))
  const entries: WidgetQuotaEntry[] = dedupedQuota.map(q => {
    const agent = q.provider as WidgetAgentId
    if (q.accountId && !accountMap.has(`${agent}\u0000${q.accountId}`)) {
      accountMap.set(`${agent}\u0000${q.accountId}`, {
        id: q.accountId,
        provider: agent,
        label: q.accountLabel || q.accountId,
      })
    }
    const rawWindows = [
      ...(q.primary ? [q.primary] : []),
      ...(q.details ?? []),
    ]
    const seenLabels = new Set<string>()
    const windows = rawWindows
      .filter(w => {
        if (!w.label || seenLabels.has(w.label)) return false
        seenLabels.add(w.label)
        return true
      })
      .map(w => ({
        label: w.label,
        percent: clampPercent01(w.percent, q.percentUnit),
        resetsAt: w.resetsAt,
      }))

    const deviceIds = Array.isArray(q.deviceIds) && q.deviceIds.length > 0
      ? [...new Set([...q.deviceIds, q.deviceId])].sort()
      : [q.deviceId]
    return {
      agent,
      accountId: q.accountId || 'default',
      accountLabel: q.accountLabel || q.accountId || agent,
      deviceId: q.deviceId,
      deviceIds,
      ...(q.deviceName ? { deviceName: q.deviceName } : {}),
      updatedAt: q.updatedAt,
      ...(q.stale || q.connection === 'stale' ? { stale: true } : {}),
      ...(q.planLabel !== undefined ? { planLabel: q.planLabel } : {}),
      windows,
    }
  })

  const records = [...recordMap.values()].sort((a, b) =>
    a.day.localeCompare(b.day) ||
    a.deviceId.localeCompare(b.deviceId) ||
    a.accountId.localeCompare(b.accountId) ||
    a.agent.localeCompare(b.agent),
  )

  return materializeAggregates({
    version: 2,
    updatedAt,
    devices: [...deviceMap.values()].sort((a, b) => a.name.localeCompare(b.name)),
    accounts: [...accountMap.values()].sort((a, b) => a.provider.localeCompare(b.provider) || a.label.localeCompare(b.label)),
    usage: {
      day: today,
      updatedAt,
      records,
      agents: [],
      days: [],
    },
    quota: {
      updatedAt,
      entries,
      agents: [],
    },
  })
}

function materializeAggregates(snapshot: WidgetSnapshotV2): WidgetSnapshotV2 {
  const today = snapshot.usage.day
  const windowDays = last7DayKeys(today)
  const agentTotals = new Map<WidgetAgentId, { tokens: number; input: number; cached: number }>(
    WIDGET_AGENTS.map(id => [id, { tokens: 0, input: 0, cached: 0 }]),
  )
  const dayTotals = new Map<string, number>(windowDays.map(d => [d, 0]))

  for (const rec of snapshot.usage.records) {
    if (dayTotals.has(rec.day)) {
      dayTotals.set(rec.day, (dayTotals.get(rec.day) ?? 0) + rec.tokens)
    }
    if (rec.day === today) {
      const agg = agentTotals.get(rec.agent)
      if (agg) {
        agg.tokens += rec.tokens
        agg.input += rec.input
        agg.cached += rec.cached
      }
    }
  }

  const quotaByAgent = WIDGET_AGENTS.map(id => {
    const matching = snapshot.quota.entries.filter(e => e.agent === id)
    if (matching.length === 0) {
      return { id, stale: false, windows: [] as Array<{ label: string; percent: number; resetsAt: string | null }> }
    }
    // Primary rollup picks the entry with lowest remaining percent (highest risk) or first healthy entry
    const primary = matching[0]!
    return {
      id,
      stale: matching.every(e => e.stale === true),
      windows: primary.windows,
    }
  })

  return {
    ...snapshot,
    usage: {
      ...snapshot.usage,
      agents: WIDGET_AGENTS.map(id => ({ id, ...agentTotals.get(id)! })),
      days: windowDays.map(day => ({ day, tokens: dayTotals.get(day) ?? 0 })),
    },
    quota: {
      ...snapshot.quota,
      agents: quotaByAgent,
    },
  }
}

export function filterWidgetSnapshotV2(
  snapshot: WidgetSnapshotV2,
  filter: { device?: string | null; account?: string | null },
): WidgetSnapshotV2 {
  const devFilter = filter.device && filter.device !== 'all' ? new Set(filter.device.split(',').map(s => s.trim()).filter(Boolean)) : null
  const acctFilter = filter.account && filter.account !== 'all' ? new Set(filter.account.split(',').map(s => s.trim()).filter(Boolean)) : null

  if (!devFilter && !acctFilter) {
    return materializeAggregates(snapshot)
  }

  const filteredRecords = snapshot.usage.records.filter(r => {
    if (devFilter && !devFilter.has(r.deviceId)) return false
    if (acctFilter && !acctFilter.has(r.accountId)) return false
    return true
  })

  const filteredEntries = snapshot.quota.entries.filter(e => {
    if (devFilter) {
      const matchesDevice = devFilter.has(e.deviceId) || (e.deviceIds?.some(id => devFilter.has(id)) ?? false)
      if (!matchesDevice) return false
    }
    if (acctFilter && !acctFilter.has(e.accountId)) return false
    return true
  })

  return materializeAggregates({
    ...snapshot,
    usage: {
      ...snapshot.usage,
      records: filteredRecords,
    },
    quota: {
      ...snapshot.quota,
      entries: filteredEntries,
    },
  })
}
