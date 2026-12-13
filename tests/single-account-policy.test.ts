import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { loadSingleAccountPolicy, SingleAccountPolicy } from '../src/single-account-policy.js'
import type { DailyEntry } from '../src/daily-cache.js'
import type { MirrorStore } from '../src/hub/mirror-store.js'
import type { SessionSummary } from '../src/types.js'

const canonical = 'codex-aaaaaaaaaaaa'
const alternate = 'codex-bbbbbbbbbbbb'
const config = { singleAccountProviders: { codex: { id: canonical, excludeDevices: ['old'] } } }
const session = (device: string, id = 'unattributed') => ({
  sessionId: device, device: { id: device, name: device },
  account: { id, provider: 'codex', label: id }, turns: [], modelBreakdown: {},
} as unknown as SessionSummary)
const day = (accountId: string): DailyEntry => ({
  date: '2020-01-01', cost: 5, savingsUSD: 0, calls: 2, sessions: 1,
  inputTokens: 10, outputTokens: 3, cacheReadTokens: 0, cacheWriteTokens: 0,
  editTurns: 0, oneShotTurns: 0, models: {}, categories: {},
  providers: { codex: { cost: 5, calls: 2 } },
  byAccount: { [accountId]: { cost: 5, calls: 2, providers: { codex: { cost: 5, calls: 2 } } } },
})

describe('single-account projection', () => {
  let home: string
  beforeEach(async () => { home = await mkdtemp(join(tmpdir(), 'codeburn-single-')); vi.stubEnv('HOME', home) })
  afterEach(async () => { vi.unstubAllEnvs(); await rm(home, { recursive: true, force: true }) })

  it('projects unknown history without changing totals or input, and excludes old devices', () => {
    const policy = new SingleAccountPolicy(config)
    const original = day('unattributed')
    const result = policy.projectDays([original], 'new')[0]!
    expect(result.cost).toBe(5)
    expect(result.byAccount?.[canonical]?.calls).toBe(2)
    expect(original.byAccount?.unattributed?.calls).toBe(2)
    expect(policy.projectDays([original], 'old')[0]).toEqual(original)
    expect(policy.projectSession(session('new'), 'local').account?.id).toBe(canonical)
    expect(policy.projectSession(session('old'), 'local').account?.id).toBe('unattributed')
    expect(new SingleAccountPolicy({}).projectDays([original], 'new')[0]).toEqual(original)
  })

  it('retains a distinct historical account even when current metadata has forgotten it', async () => {
    const store = {
      listDeviceIds: vi.fn(async () => ['new', 'old']),
      readDevicesMeta: vi.fn(async () => ({ devices: { new: { accounts: [{ id: canonical, provider: 'codex' }] } } })),
      readSessions: vi.fn(async () => [session('new', alternate)]),
      readQuotaSnapshots: vi.fn(async () => []),
      readDailyEntries: vi.fn(async () => []),
    } as unknown as MirrorStore
    const policy = await loadSingleAccountPolicy(config, store, 'old')
    expect(store.readSessions).toHaveBeenCalledWith(['new'])
    expect(policy.projectSession(session('new'), 'old').account?.id).toBe('unattributed')
    expect(policy.projectSession(session('new', alternate), 'old').account?.id).toBe(alternate)
    expect(policy.projectDays([day('unattributed')], 'new')[0]!.byAccount?.unattributed?.calls).toBe(2)
  })

  it('detects alternate accounts in historical daily data without a surviving session', async () => {
    const store = {
      listDeviceIds: vi.fn(async () => ['new']),
      readDevicesMeta: vi.fn(async () => ({ devices: {} })),
      readSessions: vi.fn(async () => []),
      readQuotaSnapshots: vi.fn(async () => []),
      readDailyEntries: vi.fn(async () => [day(alternate)]),
    } as unknown as MirrorStore
    const policy = await loadSingleAccountPolicy(config, store, 'old')
    expect(policy.projectSession(session('new'), 'old').account?.id).toBe('unattributed')
  })

  it('does no evidence I/O without an active policy and does not merge different ZCode keys', async () => {
    const store = { listDeviceIds: vi.fn() } as unknown as MirrorStore
    const disabled = await loadSingleAccountPolicy({}, store, 'dev')
    expect(disabled.enabled).toBe(false)
    expect(store.listDeviceIds).not.toHaveBeenCalled()
    const policy = new SingleAccountPolicy({ singleAccountProviders: { zcode: { id: 'zcode-aaaaaaaaaaaa' } } })
    policy.observe('dev', 'zcode', 'zcode-bbbbbbbbbbbb')
    expect(policy.account('dev', 'zcode')).toBeUndefined()
    expect(policy.account('other', 'zcode')).toBe('zcode-aaaaaaaaaaaa')
  })
})
