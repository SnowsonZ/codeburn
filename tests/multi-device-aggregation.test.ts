import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { MirrorStore } from '../src/hub/mirror-store.js'
import type { SyncedSessionRecord } from '../src/hub/types.js'
import {
  clearSessionCache,
  withSessionCompletenessAudit,
  filterProjectsByAccount,
  filterProjectsByDevice,
  parseAllSessions,
} from '../src/parser.js'
import {
  aggregateByBranch,
  aggregateByPr,
  aggregateSessions,
  sessionIdentity,
} from '../src/sessions-report.js'
import type { ProjectSummary, SessionSummary } from '../src/types.js'
import {
  buildDurablePeriod,
  canonicalSessionCountKey,
} from '../src/usage-aggregator.js'

const tempDirs: string[] = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    rmSync(dir, { recursive: true, force: true })
  }
})

function makeSyncedSession(overrides: Partial<SyncedSessionRecord>): SyncedSessionRecord {
  const ts = overrides.firstTimestamp ?? '2026-06-10T10:00:00.000Z'
  const lastTs = overrides.lastTimestamp ?? '2026-06-10T10:15:00.000Z'
  const cost = overrides.totalCostUSD ?? 1.5
  const inputTokens = overrides.totalInputTokens ?? 1000
  const outputTokens = overrides.totalOutputTokens ?? 500
  const cacheReadTokens = overrides.totalCacheReadTokens ?? 400
  const cacheWriteTokens = overrides.totalCacheWriteTokens ?? 100
  const model = 'claude-sonnet-4-5'
  return {
    sessionId: overrides.sessionId ?? 'sess-1',
    project: overrides.project ?? 'alpha',
    projectPath: overrides.projectPath ?? '/work/alpha',
    firstTimestamp: ts,
    lastTimestamp: lastTs,
    turns: overrides.turns ?? [
      {
        turnIndex: 0,
        userMessage: '',
        timestamp: ts,
        category: 'feature',
        gitBranch: 'feat/multi-device',
        prRefs: ['https://github.com/acme/alpha/pull/42'],
        assistantCalls: [
          {
            timestamp: ts,
            model,
            provider: 'claude',
            usage: {
              inputTokens,
              outputTokens,
              cacheCreationInputTokens: cacheWriteTokens,
              cacheReadInputTokens: cacheReadTokens,
            },
            costUSD: cost,
            toolCalls: [],
          },
        ],
      },
    ],
    totalCostUSD: cost,
    totalSavingsUSD: 0,
    totalInputTokens: inputTokens,
    totalOutputTokens: outputTokens,
    totalCacheWriteTokens: cacheWriteTokens,
    totalCacheReadTokens: cacheReadTokens,
    apiCalls: overrides.apiCalls ?? 1,
    modelBreakdown: overrides.modelBreakdown ?? {
      [model]: { calls: 1, costUSD: cost, savingsUSD: 0, tokens: inputTokens + outputTokens },
    },
    categoryBreakdown: overrides.categoryBreakdown ?? {
      feature: { turns: 1, costUSD: cost, savingsUSD: 0 },
    },
    toolBreakdown: {},
    skillBreakdown: {},
    subagentBreakdown: {},
    mcpBreakdown: {},
    prLinks: overrides.prLinks ?? ['https://github.com/acme/alpha/pull/42'],
    everHadBranch: true,
    device: overrides.device ?? { id: 'dev-a', name: 'MacBook Pro' },
    account: overrides.account ?? { id: 'acct-work', provider: 'claude', label: 'Work Claude' },
    updatedAt: overrides.updatedAt ?? lastTs,
    ...overrides,
  }
}

describe('T2.1 multi-device aggregation & unique keys', () => {
  it('audits the current remote sources independently of earlier local parses', async () => {
    const home = makeTempDir('remote-audit-')
    vi.stubEnv('HOME', home)
    vi.stubEnv('USERPROFILE', home)
    vi.stubEnv('CLAUDE_CONFIG_DIR', join(home, 'claude'))
    vi.stubEnv('CODEBURN_CACHE_DIR', join(home, 'cache'))
    const store = new MirrorStore(join(home, 'mirrors'))
    const localDevice = { id: 'local-id', name: 'Local' }
    const range = { start: new Date('2026-06-01T00:00:00Z'), end: new Date('2026-06-30T23:59:59Z') }
    try {
      clearSessionCache()
      await store.upsertDeviceMeta({ id: 'home', name: 'Home', registeredAt: '2026-06-01T00:00:00Z' })
      await store.upsertSessions('home', [makeSyncedSession({ device: { id: 'home', name: 'Home' } })])
      const remote = () => parseAllSessions(range, 'all', { devices: ['home'], mirrorStore: store, localDevice })
      const first = await withSessionCompletenessAudit(remote)
      expect(first.complete).toBe(true)
      expect(first.result.flatMap(p => p.sessions)).toHaveLength(1)
      const local = await withSessionCompletenessAudit(() => parseAllSessions(range, 'all', { devices: ['local'], mirrorStore: store, localDevice }))
      expect(local.complete).toBe(true)
      writeFileSync(join(home, 'mirrors', 'home', 'sessions', '2026-06.json'), '{broken')
      const damaged = await withSessionCompletenessAudit(remote)
      expect(damaged.complete).toBe(false)
      expect(damaged.result.flatMap(p => p.sessions)).toHaveLength(0)
      const combined = await withSessionCompletenessAudit(() => parseAllSessions(range, 'all', { devices: ['all'], mirrorStore: store, localDevice }))
      expect(combined.complete).toBe(false)
      let failures = 0
      await store.readSessions(['home'], range, () => { failures++ })
      await store.readSessions(['home'], range, () => { failures++ })
      expect(failures).toBe(2)
      const unknown = await withSessionCompletenessAudit(() => parseAllSessions(range, 'all', { devices: ['missing'], mirrorStore: store, localDevice }))
      expect(unknown.complete).toBe(true)
      expect(unknown.result).toEqual([])
      mkdirSync(join(home, 'mirrors', 'unreadable'))
      writeFileSync(join(home, 'mirrors', 'unreadable', 'sessions'), 'not a directory')
      const unreadable = await withSessionCompletenessAudit(() => parseAllSessions(range, 'all', { devices: ['unreadable'], mirrorStore: store, localDevice }))
      expect(unreadable.complete).toBe(false)
      const blockedRoot = join(home, 'not-a-directory')
      writeFileSync(blockedRoot, 'file')
      const inaccessible = await withSessionCompletenessAudit(() => parseAllSessions(range, 'all', { devices: ['all'], mirrorStore: new MirrorStore(blockedRoot), localDevice }))
      expect(inaccessible.complete).toBe(false)
    } finally {
      clearSessionCache()
      vi.unstubAllEnvs()
    }
  })

  it('prefixes sessionIdentity and canonicalSessionCountKey with device.id only when present', () => {
    const base = makeSyncedSession({ device: undefined })
    const devA = makeSyncedSession({ device: { id: 'dev-a', name: 'MBP' } })
    const devB = makeSyncedSession({ device: { id: 'dev-b', name: 'Home' } })

    expect(sessionIdentity(base)).not.toContain('dev-a')
    expect(sessionIdentity(devA)).not.toBe(sessionIdentity(devB))
    expect(canonicalSessionCountKey(devA)).not.toBe(canonicalSessionCountKey(devB))
    expect(canonicalSessionCountKey(base, '/work/alpha')).toBe('claude\0/work/alpha\0sess-1')
    expect(canonicalSessionCountKey(base)).toBe('claude\0alpha\0sess-1')
  })

  it('filters projects orthogonally by device and account and preserves device/account on SessionRow', () => {
    const s1 = makeSyncedSession({
      sessionId: 's1',
      device: { id: 'dev-a', name: 'MBP' },
      account: { id: 'acct-work', provider: 'claude', label: 'Work' },
      totalCostUSD: 2.0,
    })
    const s2 = makeSyncedSession({
      sessionId: 's2',
      device: { id: 'dev-b', name: 'Home' },
      account: { id: 'acct-personal', provider: 'claude', label: 'Personal' },
      totalCostUSD: 3.0,
    })
    const projects: ProjectSummary[] = [
      {
        project: 'alpha',
        projectPath: '/work/alpha',
        sessions: [s1, s2],
        totalCostUSD: 5.0,
        totalSavingsUSD: 0,
        totalInputTokens: 2000,
        totalOutputTokens: 1000,
        totalCacheWriteTokens: 200,
        totalCacheReadTokens: 800,
        apiCalls: 2,
      },
    ]

    const byDev = filterProjectsByDevice(projects, ['dev-b'])
    expect(byDev).toHaveLength(1)
    expect(byDev[0]!.sessions.map(s => s.sessionId)).toEqual(['s2'])

    const byAcct = filterProjectsByAccount(projects, ['acct-work'])
    expect(byAcct).toHaveLength(1)
    expect(byAcct[0]!.sessions.map(s => s.sessionId)).toEqual(['s1'])

    const rows = aggregateSessions(projects)
    expect(rows[0]!.device).toEqual({ id: 'dev-a', name: 'MBP' })
    expect(rows[0]!.account).toEqual({ id: 'acct-work', provider: 'claude', label: 'Work' })
  })

  it('merges mirrored remote devices, dedupes copied sessions, and reconciles Branch/PR & durable totals', async () => {
    const mirrorDir = makeTempDir('codeburn-t21-mirrors-')
    const store = new MirrorStore(mirrorDir)

    const remoteA1 = makeSyncedSession({
      sessionId: 'shared-copy',
      device: { id: 'home-mini', name: 'Home Mini' },
      account: { id: 'acct-work', provider: 'claude', label: 'Work' },
      totalCostUSD: 2.5,
      totalInputTokens: 2000,
      totalOutputTokens: 800,
      totalCacheReadTokens: 1000,
      totalCacheWriteTokens: 200,
      firstTimestamp: '2026-06-10T08:00:00.000Z',
      lastTimestamp: '2026-06-10T08:30:00.000Z',
      updatedAt: '2026-06-10T08:31:00.000Z',
    })
    // Identical copied transcript on second remote device — should be deduped!
    const remoteBDup = makeSyncedSession({
      sessionId: 'shared-copy',
      device: { id: 'office-mac', name: 'Office Mac' },
      account: { id: 'acct-work', provider: 'claude', label: 'Work' },
      totalCostUSD: 2.5,
      totalInputTokens: 2000,
      totalOutputTokens: 800,
      totalCacheReadTokens: 1000,
      totalCacheWriteTokens: 200,
      firstTimestamp: '2026-06-10T08:00:00.000Z',
      lastTimestamp: '2026-06-10T08:30:00.000Z',
      updatedAt: '2026-06-10T08:30:00.000Z',
    })
    const remoteB2 = makeSyncedSession({
      sessionId: 'office-only',
      device: { id: 'office-mac', name: 'Office Mac' },
      account: { id: 'acct-personal', provider: 'claude', label: 'Personal' },
      totalCostUSD: 4.0,
      totalInputTokens: 3000,
      totalOutputTokens: 1200,
      totalCacheReadTokens: 600,
      totalCacheWriteTokens: 300,
      firstTimestamp: '2026-06-10T11:00:00.000Z',
      lastTimestamp: '2026-06-10T11:20:00.000Z',
      updatedAt: '2026-06-10T11:21:00.000Z',
    })

    await store.upsertDeviceMeta({
      id: 'home-mini',
      name: 'Home Mini',
      registeredAt: '2026-06-01T00:00:00.000Z',
      lastSyncAt: '2026-06-10T09:00:00.000Z',
    })
    await store.upsertDeviceMeta({
      id: 'office-mac',
      name: 'Office Mac',
      registeredAt: '2026-06-01T00:00:00.000Z',
      lastSyncAt: '2026-06-10T12:00:00.000Z',
    })
    await store.upsertSessions('home-mini', [remoteA1])
    await store.upsertSessions('office-mac', [remoteBDup, remoteB2])

    const range = {
      start: new Date('2026-06-10T00:00:00.000Z'),
      end: new Date('2026-06-10T23:59:59.999Z'),
    }

    // Query both remote devices without local: 3 records -> 2 unique after dedup (2.5 + 4.0 = 6.5)
    const merged = await parseAllSessions(range, 'claude', {
      devices: ['home-mini', 'office-mac'],
      mirrorStore: store,
      localDevice: { id: 'local-mbp', name: 'Local MBP' },
    })
    expect(merged).toHaveLength(1)
    expect(merged[0]!.sessions).toHaveLength(2)
    expect(merged[0]!.totalCostUSD).toBeCloseTo(6.5, 6)

    // Verify By Branch & By PR
    const branches = aggregateByBranch(merged)
    expect(branches).toHaveLength(1)
    expect(branches[0]!.branch).toBe('feat/multi-device')
    expect(branches[0]!.cost).toBeCloseTo(6.5, 6)
    expect(branches[0]!.sessions).toBe(2)

    const prs = aggregateByPr(merged)
    expect(prs).toHaveLength(1)
    expect(prs[0]!.label).toBe('acme/alpha#42')
    expect(prs[0]!.cost).toBeCloseTo(6.5, 6)

    // Filter to acct-personal only -> 4.0
    const acctOnly = await parseAllSessions(range, 'claude', {
      devices: ['home-mini', 'office-mac'],
      accounts: ['acct-personal'],
      mirrorStore: store,
      localDevice: { id: 'local-mbp', name: 'Local MBP' },
    })
    expect(acctOnly).toHaveLength(1)
    expect(acctOnly[0]!.totalCostUSD).toBeCloseTo(4.0, 6)

    // Durable period with mirrored historical daily entry (aged-out session)
    await store.upsertDailyEntries('home-mini', [
      {
        date: '2025-12-01',
        cost: 10.0,
        savingsUSD: 0,
        calls: 20,
        sessions: 3,
        inputTokens: 5000,
        outputTokens: 2000,
        cacheReadTokens: 1000,
        cacheWriteTokens: 500,
        providers: { claude: { cost: 10.0, calls: 20 } },
        models: {},
        categories: {},
        byAccount: {
          'acct-work': {
            cost: 6.0,
            calls: 12,
            sessions: 2,
            inputTokens: 3000,
            outputTokens: 1200,
            cacheReadTokens: 600,
            cacheWriteTokens: 300,
          },
          'acct-personal': {
            cost: 4.0,
            calls: 8,
            sessions: 1,
            inputTokens: 2000,
            outputTokens: 800,
            cacheReadTokens: 400,
            cacheWriteTokens: 200,
          },
        },
      },
    ])

    const durable = await buildDurablePeriod(
      {
        label: 'Aged Day',
        range: {
          start: new Date('2025-12-01T00:00:00.000Z'),
          end: new Date('2025-12-01T23:59:59.999Z'),
        },
      },
      {
        devices: ['home-mini'],
        accounts: ['acct-work'],
        mirrorStore: store,
        localDevice: { id: 'local-mbp', name: 'Local MBP' },
      },
    )
    expect(durable.data.cost).toBeCloseTo(6.0, 6)
    expect(durable.data.calls).toBe(12)
  })
})
