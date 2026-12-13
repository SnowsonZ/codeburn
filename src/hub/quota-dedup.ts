import type { QuotaSnapshotRecord } from './types.js'

const TRANSIENT_CONNECTIONS = new Set<QuotaSnapshotRecord['connection']>([
  'transientFailure',
  'stale',
  'loading',
])

function updatedAtMs(snapshot: QuotaSnapshotRecord): number {
  const ms = Date.parse(snapshot.updatedAt)
  return Number.isNaN(ms) ? 0 : ms
}

function groupKey(snapshot: QuotaSnapshotRecord): string {
  const accountKey = snapshot.accountId?.trim() || 'default'
  return `${snapshot.provider}\u0000${accountKey}`
}

/**
 * Deduplicate Quota snapshots across devices by `(provider, accountId)`:
 * 1. Prefer `connection === 'connected'` with the newest `updatedAt`.
 * 2. If all snapshots in the group are transient failures / stale, fall back to
 *    the newest historical healthy snapshot (from `previousHealthy` or the input)
 *    with `stale: true` and `connection: 'stale'`.
 * 3. Otherwise return the newest snapshot in the group.
 */
export function dedupeQuotaSnapshots(
  snapshots: QuotaSnapshotRecord[],
  previousHealthy: QuotaSnapshotRecord[] = [],
): QuotaSnapshotRecord[] {
  const groups = new Map<string, QuotaSnapshotRecord[]>()
  for (const snap of snapshots) {
    const key = groupKey(snap)
    const list = groups.get(key) ?? []
    list.push(snap)
    groups.set(key, list)
  }

  const prevHealthyByKey = new Map<string, QuotaSnapshotRecord>()
  for (const prev of previousHealthy) {
    if (prev.connection !== 'connected') continue
    const key = groupKey(prev)
    const cur = prevHealthyByKey.get(key)
    if (!cur || updatedAtMs(prev) > updatedAtMs(cur)) {
      prevHealthyByKey.set(key, prev)
    }
  }

  const result: QuotaSnapshotRecord[] = []
  for (const [key, list] of groups.entries()) {
    const deviceIds = [...new Set(list.flatMap(s => [...(s.deviceIds ?? []), s.deviceId]).filter(Boolean))].sort()
    const connected = list
      .filter(s => s.connection === 'connected' && !s.stale)
      .sort((a, b) => updatedAtMs(b) - updatedAtMs(a))

    if (connected.length > 0) {
      result.push({ ...connected[0]!, deviceIds })
      continue
    }

    const sortedAll = [...list].sort((a, b) => updatedAtMs(b) - updatedAtMs(a))
    const allTransient = list.every(s => TRANSIENT_CONNECTIONS.has(s.connection))
    const historicalHealthy = prevHealthyByKey.get(key) ??
      list.filter(s => s.connection === 'connected').sort((a, b) => updatedAtMs(b) - updatedAtMs(a))[0]

    if (allTransient && historicalHealthy) {
      result.push({
        ...historicalHealthy,
        deviceIds,
        connection: 'stale',
        stale: true,
      })
      continue
    }

    if (sortedAll[0]) {
      result.push({ ...sortedAll[0], deviceIds })
    }
  }

  return result.sort((a, b) => {
    const pCmp = a.provider.localeCompare(b.provider)
    if (pCmp !== 0) return pCmp
    return (a.accountLabel || a.accountId).localeCompare(b.accountLabel || b.accountId)
  })
}
