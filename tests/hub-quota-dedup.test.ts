import { describe, expect, it } from 'vitest'

import { dedupeQuotaSnapshots } from '../src/hub/quota-dedup.js'
import type { QuotaSnapshotRecord } from '../src/hub/types.js'
import { buildWidgetSnapshotV2, filterWidgetSnapshotV2 } from '../src/hub/widget-snapshot-v2.js'

function snap(overrides: Partial<QuotaSnapshotRecord> = {}): QuotaSnapshotRecord {
  return {
    provider: 'codex',
    accountId: 'codex-aaa111bbb222',
    accountLabel: 'Personal Codex',
    deviceId: 'dev-mbp',
    deviceName: 'MBP',
    connection: 'connected',
    primary: { label: '5h', percent: 40, resetsAt: '2026-12-09T15:00:00.000Z' },
    details: [],
    planLabel: 'Plus',
    updatedAt: '2026-12-09T10:00:00.000Z',
    ...overrides,
  }
}

describe('quota fraction overage', () => {
  it('clamps a marked 125% fraction without treating it as a legacy percentage', () => {
    const result = buildWidgetSnapshotV2({ sessions: [], devices: [], quotaSnapshots: [snap({ percentUnit: 'fraction', primary: { label: '5h', percent: 1.25, resetsAt: null } })] })
    expect(result.quota.entries[0]!.windows[0]!.percent).toBe(1)
  })
})

describe('dedupeQuotaSnapshots', () => {
  it('deduplicates same (provider, accountId) across devices, picks newest connected, and preserves all deviceIds', () => {
    const out = dedupeQuotaSnapshots([
      snap({ deviceId: 'dev-home', primary: { label: '5h', percent: 30, resetsAt: null }, updatedAt: '2026-12-09T09:00:00.000Z' }),
      snap({ deviceId: 'dev-mbp', primary: { label: '5h', percent: 55, resetsAt: null }, updatedAt: '2026-12-09T10:00:00.000Z' }),
      snap({ deviceId: 'dev-other', connection: 'transientFailure', primary: null, updatedAt: '2026-12-09T10:05:00.000Z' }),
    ])

    expect(out).toHaveLength(1)
    expect(out[0]!.deviceId).toBe('dev-mbp')
    expect(out[0]!.deviceIds).toEqual(['dev-home', 'dev-mbp', 'dev-other'])
    expect(out[0]!.primary?.percent).toBe(55)
    expect(out[0]!.connection).toBe('connected')
  })

  it('keeps distinct accounts under the same provider side by side', () => {
    const out = dedupeQuotaSnapshots([
      snap({ accountId: 'codex-work', accountLabel: 'Work', deviceId: 'dev-mbp' }),
      snap({ accountId: 'codex-home', accountLabel: 'Home', deviceId: 'dev-home' }),
    ])

    expect(out).toHaveLength(2)
    expect(out.map(x => x.accountId).sort()).toEqual(['codex-home', 'codex-work'])
  })

  it('falls back to historical healthy snapshot marked stale when all current snapshots fail transiently', () => {
    const historical = snap({
      deviceId: 'dev-home',
      primary: { label: '5h', percent: 72, resetsAt: null },
      updatedAt: '2026-12-09T08:00:00.000Z',
    })
    const out = dedupeQuotaSnapshots(
      [
        snap({ deviceId: 'dev-mbp', connection: 'transientFailure', primary: null, updatedAt: '2026-12-09T10:00:00.000Z' }),
        snap({ deviceId: 'dev-home', connection: 'stale', primary: null, updatedAt: '2026-12-09T10:01:00.000Z' }),
      ],
      [historical],
    )

    expect(out).toHaveLength(1)
    expect(out[0]!.connection).toBe('stale')
    expect(out[0]!.stale).toBe(true)
    expect(out[0]!.primary?.percent).toBe(72)
  })

  it('retains shared-account quota in filterWidgetSnapshotV2 when filtering by any participating device', () => {
    const snapshot = buildWidgetSnapshotV2({
      sessions: [],
      devices: [
        { id: 'dev-home', name: 'home', registeredAt: '2026-12-09T00:00:00.000Z', online: true },
        { id: 'dev-mbp', name: 'MBP', registeredAt: '2026-12-09T00:00:00.000Z', online: true },
        { id: 'dev-mini', name: 'Mini', registeredAt: '2026-12-09T00:00:00.000Z', online: true },
      ],
      quotaSnapshots: [
        snap({ deviceId: 'dev-home', accountId: 'codex-shared', primary: { label: '5h', percent: 30, resetsAt: null }, updatedAt: '2026-12-09T09:00:00.000Z' }),
        snap({ deviceId: 'dev-mbp', accountId: 'codex-shared', primary: { label: '5h', percent: 60, resetsAt: null }, updatedAt: '2026-12-09T10:00:00.000Z' }),
      ],
      now: new Date('2026-12-09T10:05:00.000Z'),
    })

    // Filtering by dev-home (not the newest reporter) still retains the shared account's freshest quota
    const homeFiltered = filterWidgetSnapshotV2(snapshot, { device: 'dev-home' })
    expect(homeFiltered.quota.entries).toHaveLength(1)
    expect(homeFiltered.quota.entries[0]!.accountId).toBe('codex-shared')
    expect(homeFiltered.quota.entries[0]!.deviceIds).toEqual(['dev-home', 'dev-mbp'])
    expect(homeFiltered.quota.entries[0]!.windows[0]!.percent).toBeCloseTo(0.6, 6)

    // Filtering by an unrelated device excludes the shared account
    const miniFiltered = filterWidgetSnapshotV2(snapshot, { device: 'dev-mini' })
    expect(miniFiltered.quota.entries).toHaveLength(0)
  })
})
