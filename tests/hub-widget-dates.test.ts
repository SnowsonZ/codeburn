import { describe, expect, it } from 'vitest'
import { buildWidgetSnapshotV2 } from '../src/hub/widget-snapshot-v2.js'
import type { SessionSummary } from '../src/types.js'

describe('widget usage local dates', () => {
  it('buckets each call by its own local date and falls back to the turn', () => {
    const original = process.env.TZ
    process.env.TZ = 'Asia/Taipei'
    try {
      const session = {
        sessionId: 's', firstTimestamp: '2026-12-04T15:00:00Z', lastTimestamp: '2026-12-05T17:00:00Z',
        device: { id: 'home', name: 'home' }, account: { id: 'acct', provider: 'codex', label: 'Account' },
        turns: [{ timestamp: '2026-12-04T15:59:00Z', assistantCalls: [
          { provider: 'codex', timestamp: '2026-12-04T15:59:00Z', usage: { inputTokens: 10, outputTokens: 1 } },
          { provider: 'codex', timestamp: '2026-12-04T16:00:00Z', usage: { inputTokens: 20, outputTokens: 2, cacheReadInputTokens: 3 } },
          { provider: 'codex', timestamp: 'invalid', usage: { inputTokens: 30, outputTokens: 3 } },
        ] }],
      } as unknown as SessionSummary
      const snapshot = buildWidgetSnapshotV2({ sessions: [session], quotaSnapshots: [], devices: [], now: new Date('2026-12-05T17:00:00Z') })
      expect(snapshot.usage.day).toBe('2026-12-06')
      expect(snapshot.usage.records).toEqual([
        { day: '2026-12-04', deviceId: 'home', accountId: 'acct', agent: 'codex', tokens: 44, input: 40, cached: 0 },
        { day: '2026-12-05', deviceId: 'home', accountId: 'acct', agent: 'codex', tokens: 25, input: 23, cached: 3 },
      ])
    } finally {
      if (original === undefined) delete process.env.TZ
      else process.env.TZ = original
    }
  })

  it('uses the local date for aggregate-only sessions across a year boundary', () => {
    const original = process.env.TZ
    process.env.TZ = 'Asia/Taipei'
    try {
      const session = {
        sessionId: 's', firstTimestamp: '2026-12-31T15:00:00Z', lastTimestamp: '2026-12-31T16:00:00Z',
        account: { id: 'acct', provider: 'codex', label: 'Account' }, turns: [],
        totalInputTokens: 2, totalOutputTokens: 3, totalCacheReadTokens: 4, totalCacheWriteTokens: 5,
      } as unknown as SessionSummary
      const snapshot = buildWidgetSnapshotV2({ sessions: [session], quotaSnapshots: [], devices: [], now: new Date('2026-12-31T17:00:00Z') })
      expect(snapshot.usage.day).toBe('2027-01-01')
      expect(snapshot.usage.records[0]).toMatchObject({ day: '2027-01-01', tokens: 14, input: 11, cached: 4 })
    } finally {
      if (original === undefined) delete process.env.TZ
      else process.env.TZ = original
    }
  })
})
