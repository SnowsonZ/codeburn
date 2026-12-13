import { mkdtemp, readFile, rm, writeFile } from 'fs/promises'
import { tmpdir } from 'os'
import { join } from 'path'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { encodePushBatches, fetchRemoteSessionWhy, readSyncState, runWhyWorker, syncOnce, type SpokeWhyServerHandle } from '../src/hub/client.js'
import { MirrorStore } from '../src/hub/mirror-store.js'
import { HubServer } from '../src/hub/server.js'
import { buildMenubarPayloadForRange } from '../src/usage-aggregator.js'
import { readAccountLog } from '../src/account-resolver.js'
import type { OptimizeFindingRecord, QuotaSnapshotRecord, SyncedSessionRecord, YieldSessionRecord } from '../src/hub/types.js'
import * as dailyCache from '../src/daily-cache.js'
import { aggregateProjectsIntoDays } from '../src/day-aggregator.js'
import { projectHarnessSessions } from '../src/harness-accounts.js'
import type { ProjectSummary } from '../src/types.js'
import * as hermesAccountDays from '../src/hermes-account-days.js'
import * as parser from '../src/parser.js'
import * as accountResolver from '../src/account-resolver.js'

const tempDirs: string[] = []
const servers: HubServer[] = []
const spokeWhyServers: SpokeWhyServerHandle[] = []

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'codeburn-hub-client-'))
  tempDirs.push(dir)
  return dir
}

function makeSession(id: string, deviceId: string, deviceName: string, ts: string): SyncedSessionRecord {
  return {
    sessionId: id,
    project: 'demo-proj',
    device: { id: deviceId, name: deviceName },
    account: { id: 'acc-1', provider: 'codex', label: 'Work Codex' },
    firstTimestamp: ts,
    lastTimestamp: ts,
    updatedAt: ts,
    totalCostUSD: 0.12,
    totalSavingsUSD: 0,
    totalInputTokens: 1000,
    totalOutputTokens: 200,
    totalReasoningTokens: 0,
    totalCacheReadTokens: 0,
    totalCacheWriteTokens: 0,
    apiCalls: 1,
    turns: [],
    modelBreakdown: {},
    toolBreakdown: {},
    mcpBreakdown: {},
    bashBreakdown: {},
    categoryBreakdown: {
      coding: { turns: 1, costUSD: 0.12, savingsUSD: 0, retries: 0, editTurns: 1, oneShotTurns: 1 },
      debugging: { turns: 0, costUSD: 0, savingsUSD: 0, retries: 0, editTurns: 0, oneShotTurns: 0 },
      feature: { turns: 0, costUSD: 0, savingsUSD: 0, retries: 0, editTurns: 0, oneShotTurns: 0 },
      refactoring: { turns: 0, costUSD: 0, savingsUSD: 0, retries: 0, editTurns: 0, oneShotTurns: 0 },
      testing: { turns: 0, costUSD: 0, savingsUSD: 0, retries: 0, editTurns: 0, oneShotTurns: 0 },
      exploration: { turns: 0, costUSD: 0, savingsUSD: 0, retries: 0, editTurns: 0, oneShotTurns: 0 },
      planning: { turns: 0, costUSD: 0, savingsUSD: 0, retries: 0, editTurns: 0, oneShotTurns: 0 },
      delegation: { turns: 0, costUSD: 0, savingsUSD: 0, retries: 0, editTurns: 0, oneShotTurns: 0 },
      git: { turns: 0, costUSD: 0, savingsUSD: 0, retries: 0, editTurns: 0, oneShotTurns: 0 },
      'build/deploy': { turns: 0, costUSD: 0, savingsUSD: 0, retries: 0, editTurns: 0, oneShotTurns: 0 },
      conversation: { turns: 0, costUSD: 0, savingsUSD: 0, retries: 0, editTurns: 0, oneShotTurns: 0 },
      brainstorming: { turns: 0, costUSD: 0, savingsUSD: 0, retries: 0, editTurns: 0, oneShotTurns: 0 },
      general: { turns: 0, costUSD: 0, savingsUSD: 0, retries: 0, editTurns: 0, oneShotTurns: 0 },
    },
    skillBreakdown: {},
    subagentBreakdown: {},
  }
}

afterEach(async () => {
  while (spokeWhyServers.length > 0) {
    await spokeWhyServers.pop()!.stop().catch(() => {})
  }
  while (servers.length > 0) {
    await servers.pop()!.stop().catch(() => {})
  }
  while (tempDirs.length > 0) {
    await rm(tempDirs.pop()!, { recursive: true, force: true })
  }
})

describe('Hub Spoke client (syncOnce & failover)', () => {
  it('does not persist explicit date-only account projections in outgoing session or daily data', async () => {
    const dir = await makeTempDir()
    const server = new HubServer({ port: 0, host: '127.0.0.1', dataDir: join(dir, 'hub') })
    servers.push(server)
    const { url } = await server.start()
    const registered = await fetch(`${url}/api/v1/devices/register`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${server.getPairingKey()}` }, body: JSON.stringify({ id: 'source', name: 'source', fingerprint: 'fixture' }) }).then(r => r.json() as Promise<{ syncToken: string }>)
    const dayDate = '2025-01-01'
    const start = new Date(2025, 0, 1), until = new Date(2025, 0, 2)
    const slice = { cost: 2, calls: 1 }
    const day = { date: dayDate, cost: 2, savingsUSD: 0, calls: 1, sessions: 1, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, editTurns: 0, oneShotTurns: 0, models: {}, categories: {}, providers: { codex: slice }, byAccount: { unattributed: { ...slice, providers: { codex: slice } } } }
    const session = { ...makeSession('historical', 'source', 'source', start.toISOString()), account: { id: 'unattributed', provider: 'codex', label: 'unattributed' } }
    const parsed = [{ sessions: [session] }] as unknown as Awaited<ReturnType<typeof parser.parseAllSessions>>
    const parse = vi.spyOn(parser, 'parseAllSessions').mockResolvedValue(parsed)
    const load = vi.spyOn(dailyCache, 'loadDailyCache').mockResolvedValue({ ...dailyCache.emptyCache(), tzKey: dailyCache.currentTzKey(), days: [day] })
    try {
      const result = await syncOnce({
        config: { hubs: [{ id: 'hub', name: 'Hub', url }], accountBackfillRules: [{ id: 'codex-manual', label: 'Manual', provider: 'codex', deviceId: 'source', from: start.toISOString(), until: until.toISOString(), dailyDate: dayDate }] },
        authStore: { version: 1, tokens: { hub: { hubId: 'hub', url, deviceId: 'source', syncToken: registered.syncToken, updatedAt: '' } } },
        device: { id: 'source', name: 'source' }, statePath: join(dir, 'state.json'), mirrorStore: new MirrorStore(join(dir, 'mirror')),
        yieldRecords: [], optimizeFindings: [], quotaSnapshots: [], includeQuota: false,
      })
      expect(result.ok).toBe(true)
      expect((await server.store.readSessions(['source']))[0]!.account?.id).toBe('unattributed')
      expect((await server.store.readDailyEntries('source'))[0]!.byAccount?.unattributed?.cost).toBe(2)
    } finally { parse.mockRestore(); load.mockRestore() }
  })
  it('uses a longer bounded request timeout only for historical sync, unless explicitly set', async () => {
    const dir = await makeTempDir()
    const url = 'http://127.0.0.1:12345'
    const options = {
      config: { hubs: [{ id: 'hub', name: 'Hub', url }] },
      authStore: { version: 1 as const, tokens: { hub: { hubId: 'hub', url, deviceId: 'source', syncToken: 'fixture', updatedAt: '' } } },
      device: { id: 'source', name: 'source' }, statePath: join(dir, 'state.json'), mirrorStore: new MirrorStore(join(dir, 'mirror')),
      sessions: [], dailyEntries: [], skipLocalScan: true,
    }
    const originalTimeout = AbortSignal.timeout.bind(AbortSignal)
    const timeout = vi.spyOn(AbortSignal, 'timeout').mockImplementation(ms => originalTimeout(ms))
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async input => new Response(JSON.stringify(
      String(input).endsWith('/sync/push') ? { ok: true } : { bundles: [], devices: [] },
    ), { status: 200 }))
    try {
      for (const [mode, expected] of [
        [{ historyFrom: '2025-01-01' }, 45_000],
        [{ historyFrom: '2025-01-01', timeoutMs: 1_234 }, 1_234],
        [{}, 8_000],
        [{ urgent: true }, 8_000],
      ] as const) {
        timeout.mockClear()
        expect((await syncOnce({ ...options, ...mode })).ok).toBe(true)
        expect(timeout.mock.calls.map(([ms]) => ms)).toEqual([expected, expected])
      }
    } finally { timeout.mockRestore(); fetchMock.mockRestore() }
  })
  it('backfills the inclusive local date without changing the incremental cursor or auxiliary data', async () => {
    const dir = await makeTempDir()
    const server = new HubServer({ port: 0, host: '127.0.0.1', dataDir: join(dir, 'hub') })
    servers.push(server)
    const { url } = await server.start()
    const registered = await fetch(`${url}/api/v1/devices/register`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${server.getPairingKey()}` }, body: JSON.stringify({ id: 'source', name: 'source', fingerprint: 'fixture' }) }).then(r => r.json() as Promise<{ syncToken: string }>)
    const options = {
      config: { hubs: [{ id: 'hub', name: 'Hub', url }] },
      authStore: { version: 1 as const, tokens: { hub: { hubId: 'hub', url, deviceId: 'source', syncToken: registered.syncToken, updatedAt: '' } } },
      device: { id: 'source', name: 'source' }, statePath: join(dir, 'state.json'), mirrorStore: new MirrorStore(join(dir, 'mirror')),
    }
    const day = { date: '2025-01-01', cost: 5, savingsUSD: 0, calls: 1, sessions: 1, inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0, editTurns: 0, oneShotTurns: 0, models: {}, categories: {}, providers: {} }
    expect((await syncOnce({ ...options, sessions: [], dailyEntries: [day], skipLocalScan: true })).ok).toBe(true)
    const before = await readSyncState(options.statePath)
    const old = makeSession('old', 'source', 'source', '2025-01-01T12:00:00.000Z')
    const parsed = [{ sessions: [old] }] as unknown as Awaited<ReturnType<typeof parser.parseAllSessions>>
    const concurrentState = JSON.stringify({ ...before, pushCursor: '2099-01-01T00:00:00.000Z', lastSyncAt: '2099-01-01T00:00:00.000Z', lastSyncError: 'concurrent sync state' }, null, 2)
    const parse = vi.spyOn(parser, 'parseAllSessions').mockImplementation(async () => {
      await writeFile(options.statePath, concurrentState)
      return parsed
    })
    const accounts = vi.spyOn(accountResolver, 'applyAccounts').mockResolvedValue(parsed)
    try {
      for (let i = 0; i < 2; i++) expect((await syncOnce({ ...options, historyFrom: '2025-01-01' })).ok).toBe(true)
      const range = parse.mock.calls[0][0]!
      expect([range.start.getFullYear(), range.start.getMonth(), range.start.getDate(), range.start.getHours()]).toEqual([2025, 0, 1, 0])
      expect(await readFile(options.statePath, 'utf8')).toBe(concurrentState)
      expect(await server.store.readSessions(['source'])).toHaveLength(1)
      expect(await server.store.readDailyEntries('source')).toEqual([day])
      expect((await syncOnce({ ...options, historyFrom: '2025-02-30' })).error).toBe('invalid_history_from')
      expect((await syncOnce({ ...options, historyFrom: '2025-01-01', urgent: true })).ok).toBe(false)
      parse.mockRejectedValueOnce(new Error('scan failed'))
      expect((await syncOnce({ ...options, historyFrom: '2025-01-01' })).ok).toBe(false)
      expect(await readFile(options.statePath, 'utf8')).toBe(concurrentState)
      expect((await syncOnce({ ...options, historyFrom: '2025-01-01', authStore: { version: 1, tokens: {} } })).ok).toBe(false)
      expect(await readFile(options.statePath, 'utf8')).toBe(concurrentState)
    } finally { parse.mockRestore(); accounts.mockRestore() }
  })
  it('backfills only sealed daily entries in the requested history window', async () => {
    const dir = await makeTempDir()
    const server = new HubServer({ port: 0, host: '127.0.0.1', dataDir: join(dir, 'hub') })
    servers.push(server)
    const { url } = await server.start()
    const registered = await fetch(`${url}/api/v1/devices/register`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${server.getPairingKey()}` }, body: JSON.stringify({ id: 'source', name: 'source', fingerprint: 'fixture' }) }).then(r => r.json() as Promise<{ syncToken: string }>)
    const day = { date: '2025-01-01', cost: 2, savingsUSD: 0, calls: 1, sessions: 1, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, editTurns: 0, oneShotTurns: 0, models: {}, categories: {}, providers: { hermes: { calls: 1, cost: 2 } } }
    const load = vi.spyOn(dailyCache, 'loadDailyCache').mockResolvedValue({ ...dailyCache.emptyCache(), days: [{ ...day, date: '2024-12-31' }, day] })
    try {
      const result = await syncOnce({ historyFrom: '2025-01-01', config: { hubs: [{ id: 'hub', name: 'hub', url }] }, authStore: { version: 1, tokens: { hub: { hubId: 'hub', url, deviceId: 'source', syncToken: registered.syncToken, updatedAt: '' } } }, device: { id: 'source', name: 'source' }, sessions: [], statePath: join(dir, 'state'), mirrorStore: new MirrorStore(join(dir, 'mirror')) })
      expect(result.ok).toBe(true)
      expect((await server.store.readDailyEntries('source')).map(row => row.date)).toEqual(['2025-01-01'])
    } finally { load.mockRestore() }
  })

  it('keeps reconciled Hermes historical accounts across incremental and urgent pushes', async () => {
    const dir = await makeTempDir()
    const server = new HubServer({ port: 0, host: '127.0.0.1', dataDir: join(dir, 'hub') })
    servers.push(server)
    const { url } = await server.start()
    const registered = await fetch(`${url}/api/v1/devices/register`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${server.getPairingKey()}` }, body: JSON.stringify({ id: 'source', name: 'source', fingerprint: 'fixture' }) }).then(r => r.json() as Promise<{ syncToken: string }>)
    const slice = { cost: 2, calls: 1 }
    const day = { date: '2026-01-01', cost: 2, savingsUSD: 0, calls: 1, sessions: 1, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, editTurns: 0, oneShotTurns: 0, models: {}, categories: {}, providers: { hermes: slice }, byAccount: { unattributed: { ...slice, providers: { hermes: slice } } } }
    const corrected = { ...day, byAccount: { 'zcode-aaaaaaaaaaaa': { ...slice, providers: { hermes: slice } } } }
    const unrelated = { ...day, date: '2026-01-02', providers: { codex: slice }, byAccount: { 'codex-bbbbbbbbbbbb': { ...slice, providers: { codex: slice } } } }
    const cache = { ...dailyCache.emptyCache(), days: [day, unrelated] }
    const load = vi.spyOn(dailyCache, 'loadDailyCache').mockResolvedValue(cache)
    const project = vi.spyOn(hermesAccountDays, 'projectHermesAccountDays').mockResolvedValueOnce([corrected, unrelated]).mockResolvedValueOnce([day, unrelated]).mockResolvedValueOnce([corrected, unrelated]).mockResolvedValue([day, unrelated])
    const options = {
      config: { hubs: [{ id: 'hub', name: 'Hub', url }], hermesBillingAccounts: { zai: 'zcode-aaaaaaaaaaaa' } },
      authStore: { version: 1 as const, tokens: { hub: { hubId: 'hub', url, deviceId: 'source', syncToken: registered.syncToken, updatedAt: '' } } },
      device: { id: 'source', name: 'source' }, sessions: [], yieldRecords: [], optimizeFindings: [], quotaSnapshots: [], includeQuota: false,
      statePath: join(dir, 'state.json'), mirrorStore: new MirrorStore(join(dir, 'mirror')),
    }
    try {
      expect((await syncOnce({ ...options, force: true })).ok).toBe(true)
      expect((await syncOnce(options)).ok).toBe(true)
      const originalFetch = globalThis.fetch
      let reconciledSent = false
      const legacyNormal = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
        if (String(input).endsWith('/api/v1/sync/capabilities')) return new Response('', { status: 404 })
        if (String(input).endsWith('/api/v1/sync/push')) {
          const body = JSON.parse(String(init?.body)) as { dailyEntries?: Array<{ date: string }> }
          reconciledSent = (body.dailyEntries ?? []).some(row => row.date === day.date)
        }
        return originalFetch(input, init)
      })
      try { expect((await syncOnce({ ...options, force: true })).ok).toBe(true) } finally { legacyNormal.mockRestore() }
      expect(reconciledSent).toBe(true)
      let legacyHermesRows = -1
      const legacy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
        const path = String(input)
        if (path.endsWith('/api/v1/sync/capabilities')) return new Response('', { status: 404 })
        if (path.endsWith('/api/v1/sync/push')) {
          const body = JSON.parse(String(init?.body)) as { dailyEntries?: Array<{ providers: Record<string, unknown> }> }
          legacyHermesRows = (body.dailyEntries ?? []).filter(day => Object.hasOwn(day.providers, 'hermes')).length
        }
        return originalFetch(input, init)
      })
      try { expect((await syncOnce({ ...options, urgent: true })).ok).toBe(true) } finally { legacy.mockRestore() }
      expect(legacyHermesRows).toBe(0)
      const stored = await server.store.readDailyEntries('source')
      expect(stored.find(d => d.date === day.date)?.byAccount?.['zcode-aaaaaaaaaaaa']?.cost).toBe(2)
      expect(stored.find(d => d.date === unrelated.date)?.providers.codex.cost).toBe(2)
      expect(project).toHaveBeenCalledTimes(3)
    } finally { project.mockRestore(); load.mockRestore() }
  })
  it('preserves mixed provider totals when Hermes attribution is unresolved', async () => {
    const dir = await makeTempDir()
    const server = new HubServer({ port: 0, host: '127.0.0.1', dataDir: join(dir, 'hub') })
    servers.push(server)
    const { url } = await server.start()
    const registered = await fetch(`${url}/api/v1/devices/register`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${server.getPairingKey()}` }, body: JSON.stringify({ id: 'source', name: 'source', fingerprint: 'fixture' }) }).then(r => r.json() as Promise<{ syncToken: string }>)
    const day = { date: '2026-01-01', cost: 5, savingsUSD: 0, calls: 2, sessions: 2, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, editTurns: 0, oneShotTurns: 0, models: {}, categories: {}, providers: { hermes: { cost: 2, calls: 1 }, codex: { cost: 3, calls: 1 } }, byAccount: { unattributed: { cost: 2, calls: 1, providers: { hermes: { cost: 2, calls: 1 } } }, 'codex-bbbbbbbbbbbb': { cost: 3, calls: 1, providers: { codex: { cost: 3, calls: 1 } } } } }
    const load = vi.spyOn(dailyCache, 'loadDailyCache').mockResolvedValue({ ...dailyCache.emptyCache(), days: [day] })
    const project = vi.spyOn(hermesAccountDays, 'projectHermesAccountDays').mockResolvedValue([day])
    const opts = { config: { hubs: [{ id: 'hub', name: 'Hub', url }], hermesBillingAccounts: { zai: 'zcode-aaaaaaaaaaaa' } }, authStore: { version: 1 as const, tokens: { hub: { hubId: 'hub', url, deviceId: 'source', syncToken: registered.syncToken, updatedAt: '' } } }, device: { id: 'source', name: 'source' }, sessions: [], yieldRecords: [], optimizeFindings: [], quotaSnapshots: [], includeQuota: false, statePath: join(dir, 'state'), mirrorStore: new MirrorStore(join(dir, 'mirror')) }
    try {
      expect((await syncOnce(opts)).ok).toBe(true)
      expect((await syncOnce({ ...opts, urgent: true })).ok).toBe(true)
      const stored = (await server.store.readDailyEntries('source'))[0]!
      expect(stored.cost).toBe(5)
      expect(stored.providers.codex.cost).toBe(3)
      expect(stored.byAccount?.unattributed.cost).toBe(2)
    } finally { load.mockRestore(); project.mockRestore() }
  })

  it('uses each Hub registration and an independent cursor after failover', async () => {
    const dir = await makeTempDir()
    const first = new HubServer({ port: 0, host: '127.0.0.1', dataDir: join(dir, 'first') })
    const second = new HubServer({ port: 0, host: '127.0.0.1', dataDir: join(dir, 'second') })
    servers.push(first, second)
    const a = await first.start(), b = await second.start()
    const register = (server: HubServer, url: string, id: string) => fetch(`${url}/api/v1/devices/register`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${server.getPairingKey()}` }, body: JSON.stringify({ id, name: id, fingerprint: 'fixture' }) }).then(r => r.json() as Promise<{ syncToken: string }>)
    const one = await register(first, a.url, 'device-one'), two = await register(second, b.url, 'device-two')
    const options = { config: { hubs: [{ id: 'one', name: 'one', url: a.url }, { id: 'two', name: 'two', url: b.url }] }, authStore: { version: 1 as const, tokens: { one: { hubId: 'one', url: a.url, deviceId: 'device-one', syncToken: one.syncToken, updatedAt: '' }, two: { hubId: 'two', url: b.url, deviceId: 'device-two', syncToken: two.syncToken, updatedAt: '' } } }, device: { id: 'device-one', name: 'source' }, sessions: [makeSession('history', 'device-one', 'source', '2026-01-01T00:00:00Z')], dailyEntries: [], skipLocalScan: true, statePath: join(dir, 'state'), mirrorStore: new MirrorStore(join(dir, 'mirror')), timeoutMs: 1000 }
    expect((await syncOnce(options)).hubId).toBe('one')
    await first.stop()
    expect((await syncOnce(options)).hubId).toBe('two')
    expect((await second.store.readSessions(['device-two']))[0]?.sessionId).toBe('history')
    expect((await readSyncState(options.statePath)).hubCursors?.two).toBeTruthy()
  })

  it('round-trips provider-matched call accounts without leaking labels', async () => {
    const dir = await makeTempDir()
    const store = new MirrorStore(join(dir, 'mirror'))
    for (const provider of ['codex', 'zcode'] as const) {
      const session = makeSession(`mixed-${provider}`, 'source', 'source', '2026-01-01T12:00:00Z')
      session.account = { id: `${provider}-aaaaaaaaaaaa`, provider, label: 'private label' }
      const call = { provider, model: 'model', usage: { inputTokens: 0, outputTokens: 0, cacheCreationInputTokens: 0, cacheReadInputTokens: 0, cachedInputTokens: 0, reasoningTokens: 0, webSearchRequests: 0 }, costUSD: 1, tools: [], mcpTools: [], skills: [], subagentTypes: [], hasAgentSpawn: false, hasPlanMode: false, speed: 'standard' as const, timestamp: session.firstTimestamp }
      session.turns = [{ userMessage: '', timestamp: session.firstTimestamp, sessionId: session.sessionId, category: 'coding', retries: 0, hasEdits: false, assistantCalls: [
        { ...call, account: { id: `${provider}-bbbbbbbbbbbb`, provider, label: 'secret label' } },
        { ...call, account: { id: 'unknown', provider, label: 'secret label' } },
      ] }]
      await store.upsertSessions('source', [session])
      const restored = (await store.readSessions(['source'])).find(s => s.sessionId === session.sessionId)!
      expect(restored.turns[0]!.assistantCalls.map(c => c.account?.id)).toEqual([`${provider}-bbbbbbbbbbbb`, 'unknown'])
      expect(JSON.stringify(restored.turns)).not.toContain('secret label')
      const days = aggregateProjectsIntoDays([{ project: 'safe', projectPath: '', sessions: [restored] }])
      expect(days[0]!.byAccount?.[`${provider}-bbbbbbbbbbbb`]?.cost).toBe(1)
      expect(days[0]!.byAccount?.unknown?.cost).toBe(1)
    }
  })

  it('preserves unattributed calls across Hub push, pull and account filters', async () => {
    const dir = await makeTempDir()
    const server = new HubServer({ port: 0, host: '127.0.0.1', dataDir: join(dir, 'hub') })
    servers.push(server)
    const { url } = await server.start()
    const register = (id: string) => fetch(`${url}/api/v1/devices/register`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${server.getPairingKey()}` }, body: JSON.stringify({ id, name: id, fingerprint: `fixture-${id}` }) }).then(r => r.json() as Promise<{ syncToken: string }>)
    const source = await register('source'), reader = await register('reader')
    const config = { hubs: [{ id: 'hub', name: 'Hub', url }] }
    const options = (id: string, syncToken: string) => ({ config, authStore: { version: 1 as const, tokens: { hub: { hubId: 'hub', url, deviceId: id, syncToken, updatedAt: '' } } }, device: { id, name: id }, statePath: join(dir, `${id}-state`), mirrorStore: new MirrorStore(join(dir, `${id}-mirror`)), dailyEntries: [], skipLocalScan: true })
    const session = makeSession('mixed', 'source', 'source', '2026-01-01T12:00:00Z')
    const id = 'codex-123456abcdef'
    session.account = { id, provider: 'codex', label: 'private account' }
    const call = { provider: 'codex', model: 'model', usage: { inputTokens: 0, outputTokens: 0, cacheCreationInputTokens: 0, cacheReadInputTokens: 0, cachedInputTokens: 0, reasoningTokens: 0, webSearchRequests: 0 }, costUSD: 1, tools: [], mcpTools: [], skills: [], subagentTypes: [], hasAgentSpawn: false, hasPlanMode: false, speed: 'standard' as const, timestamp: session.firstTimestamp }
    session.turns = [{ userMessage: '', timestamp: session.firstTimestamp, sessionId: session.sessionId, category: 'coding', retries: 0, hasEdits: false, assistantCalls: [
      { ...call, account: { id, provider: 'codex', label: 'private account' } },
      { ...call, costUSD: 2, account: { id: 'unattributed', provider: 'codex', label: 'private label' } },
    ] }]
    session.apiCalls = 2; session.totalCostUSD = 3
    expect((await syncOnce({ ...options('source', source.syncToken), sessions: [session] })).ok).toBe(true)
    const target = options('reader', reader.syncToken)
    expect((await syncOnce({ ...target, sessions: [] })).ok).toBe(true)
    const mirrored = (await target.mirrorStore.readSessions(['source']))[0]!
    expect(mirrored.turns[0]!.assistantCalls[1]!.account).toEqual({ id: 'unattributed', provider: 'codex', label: 'unattributed' })
    const projects = projectHarnessSessions([{ project: 'safe', projectPath: '', sessions: [mirrored] } as ProjectSummary])
    const known = parser.filterProjectsByAccount(projects, [id])
    const fallback = parser.filterProjectsByAccount(projects, ['harness:codex'])
    expect([known[0]?.totalCostUSD, known[0]?.sessions[0]?.apiCalls]).toEqual([1, 1])
    expect([fallback[0]?.totalCostUSD, fallback[0]?.sessions[0]?.apiCalls]).toEqual([2, 1])
  })

  it('rejects oversized indivisible records and replacement sets before sending anything', () => {
    const device = { id: 'source', name: 'source' }
    const giant = 'x'.repeat(16 * 1024 * 1024)
    expect(() => encodePushBatches({ device, sessions: [{ sessionId: giant } as SyncedSessionRecord] }))
      .toThrow('sync_push_sessions_item_too_large')
    expect(() => encodePushBatches({ device, optimizeFindings: [{ title: giant } as OptimizeFindingRecord] }))
      .toThrow('sync_push_optimizeFindings_too_large')
    expect(() => encodePushBatches({ device, quotaSnapshots: [{ provider: giant } as QuotaSnapshotRecord] }))
      .toThrow('sync_push_quotaSnapshots_too_large')
  })
  it('retries bounded first-sync batches without losing sessions to an intermediate pull', async () => {
    const dir = await makeTempDir()
    const server = new HubServer({ port: 0, host: '127.0.0.1', dataDir: join(dir, 'hub') })
    servers.push(server)
    const { url } = await server.start()
    const register = (id: string) => fetch(`${url}/api/v1/devices/register`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${server.getPairingKey()}` },
      body: JSON.stringify({ id, name: id, fingerprint: `fp-${id}` }),
    }).then(r => r.json() as Promise<{ syncToken: string }>)
    const source = await register('source')
    const reader = await register('reader')
    // Cross two 15 MiB boundaries without allocating a million tiny objects.
    const breakdown = Object.fromEntries(Array.from({ length: 200 }, (_, i) => [`tool-${i}-${'x'.repeat(85)}`, { calls: 1 }]))
    const sessions = Array.from({ length: 1485 }, (_, i) => ({
      ...makeSession(`session-${i}`, 'source', 'source', '2025-01-01T00:00:00.000Z'), toolBreakdown: breakdown,
    }))
    const dailyEntries = Array.from({ length: 237 }, (_, i) => ({
      date: new Date(Date.UTC(2025, 0, i + 1)).toISOString().slice(0, 10), cost: i + 1, savingsUSD: 0,
      calls: 1, sessions: 1, inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0,
      editTurns: 0, oneShotTurns: 0, models: {}, categories: {}, providers: {},
    }))
    const options = {
      config: { hubs: [{ id: 'hub', name: 'Hub', url }] },
      authStore: { version: 1 as const, tokens: { hub: { hubId: 'hub', url, deviceId: 'source', syncToken: source.syncToken, updatedAt: '' } } },
      device: { id: 'source', name: 'source' }, sessions, dailyEntries, skipLocalScan: true,
      statePath: join(dir, 'source-state.json'), mirrorStore: new MirrorStore(join(dir, 'source-mirror')), timeoutMs: 30000,
    }
    const realFetch = globalThis.fetch
    let attempts = 0
    let intermediate: any
    const requestSizes: number[] = []
    const spy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      if (String(input).endsWith('/sync/push')) {
        requestSizes.push(Buffer.byteLength(String(init?.body)))
        attempts++
        if (attempts === 2) return new Response('', { status: 503 })
        const response = await realFetch(input, init)
        if (attempts === 1) {
          intermediate = await realFetch(`${url}/api/v1/sync/pull?exclude=reader`, {
            headers: { Authorization: `Bearer ${reader.syncToken}` },
          }).then(r => r.json())
        }
        return response
      }
      return realFetch(input, init)
    })
    try {
      const failed = await syncOnce(options)
      expect(failed.ok).toBe(false)
      expect((await readSyncState(options.statePath)).pushCursor).toBeUndefined()
      const readerStore = new MirrorStore(join(dir, 'reader-mirror'))
      await readerStore.applyRemoteBundle(intermediate.bundles.find((b: any) => b.device.id === 'source'))
      const firstCount = (await readerStore.readSessions(['source'])).length
      expect(firstCount).toBeGreaterThan(0)
      expect(firstCount).toBeLessThan(sessions.length)
      const retry = await syncOnce(options)
      expect(retry.ok, retry.error).toBe(true)
      const cursors = (await readerStore.readDevicesMeta()).cursors
      const pull = new URL(`${url}/api/v1/sync/pull`)
      pull.searchParams.set('exclude', 'reader')
      pull.searchParams.set('cursors', JSON.stringify(cursors))
      const result: any = await realFetch(pull, { headers: { Authorization: `Bearer ${reader.syncToken}` } }).then(r => r.json())
      const bundle = result.bundles.find((b: any) => b.device.id === 'source')
      await readerStore.applyRemoteBundle(bundle)
      expect(await readerStore.readSessions(['source'])).toHaveLength(sessions.length)
      expect(await readerStore.readDailyEntries('source')).toEqual(dailyEntries)
      // Two attempts before the injected failure, then at least three batches.
      expect(requestSizes.length).toBeGreaterThanOrEqual(5)
      expect(Math.max(...requestSizes)).toBeLessThan(16 * 1024 * 1024)
      expect(requestSizes.reduce((a, b) => a + b, 0)).toBeGreaterThan(16 * 1024 * 1024)
      const added = makeSession('new-session', 'source', 'source', '2025-01-01T00:00:00.000Z')
      expect((await syncOnce({ ...options, sessions: [added] })).ok).toBe(true)
      pull.searchParams.set('cursors', JSON.stringify((await readerStore.readDevicesMeta()).cursors))
      const delta: any = await realFetch(pull, { headers: { Authorization: `Bearer ${reader.syncToken}` } }).then(r => r.json())
      const deltaBundle = delta.bundles.find((b: any) => b.device.id === 'source')
      expect(Object.values(deltaBundle.sessionsByMonth).flat()).toHaveLength(1)
    } finally {
      spy.mockRestore()
    }
  }, 120000)

  it('fails over from unreachable hub to healthy hub, pushes local sessions, pulls remote bundles, and advances cursor', async () => {
    const dir = await makeTempDir()
    const server = new HubServer({
      port: 0,
      host: '127.0.0.1',
      dataDir: join(dir, 'hub-data'),
    })
    servers.push(server)
    const { url } = await server.start()

    const pairingKey = server.getPairingKey()
    const regA = await fetch(`${url}/api/v1/devices/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${pairingKey}` },
      body: JSON.stringify({ id: 'dev-mbp', name: 'MacBook Pro', fingerprint: 'fp-mbp' }),
    }).then(r => r.json() as Promise<{ syncToken: string }>)

    const regB = await fetch(`${url}/api/v1/devices/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${pairingKey}` },
      body: JSON.stringify({ id: 'dev-home', name: 'Home Mini', fingerprint: 'fp-home' }),
    }).then(r => r.json() as Promise<{ syncToken: string }>)

    const homeSession = makeSession('sess-home-1', 'dev-home', 'Home Mini', '2026-04-10T08:00:00.000Z')
    const pushB = await fetch(`${url}/api/v1/sync/push`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${regB.syncToken}` },
      body: JSON.stringify({
        device: { id: 'dev-home', name: 'Home Mini' },
        cursor: '2026-04-10T08:05:00.000Z',
        sessions: [homeSession],
        dailyEntries: [],
      }),
    })
    expect(pushB.status).toBe(200)

    const mbpStore = new MirrorStore(join(dir, 'mbp-mirrors'))
    const statePath = join(dir, 'mbp-sync-state.json')
    const mbpSession = makeSession('sess-mbp-1', 'dev-mbp', 'MacBook Pro', '2026-04-10T09:00:00.000Z')
    const unreachableUrl = 'http://localhost:1'

    const config = {
      hubs: [
        { id: 'dead-hub', name: 'Dead', url: unreachableUrl },
        { id: 'home-hub', name: 'Home', url },
      ],
    }
    const authStore = {
      version: 1 as const,
      tokens: {
        'dead-hub': { hubId: 'dead-hub', url: unreachableUrl, deviceId: 'dev-mbp', syncToken: 'tok-dead', registeredAt: '2026-04-10T00:00:00Z' },
        'home-hub': { hubId: 'home-hub', url, deviceId: 'dev-mbp', syncToken: regA.syncToken, registeredAt: '2026-04-10T00:00:00Z' },
      },
    }

    const res1 = await syncOnce({
      mirrorStore: mbpStore,
      statePath,
      config,
      authStore,
      device: { id: 'dev-mbp', name: 'MacBook Pro' },
      sessions: [mbpSession],
      dailyEntries: [],
      skipLocalScan: true,
      timeoutMs: 1500,
    })

    expect(res1.ok).toBe(true)
    expect(res1.hubId).toBe('home-hub')
    expect(res1.pushedSessions).toBe(1)
    expect(res1.pulledBundles).toBe(1)

    const pulled = await mbpStore.readSessions(['dev-home'])
    expect(pulled).toHaveLength(1)
    expect(pulled[0].sessionId).toBe('sess-home-1')

    const state = await readSyncState(statePath)
    expect(state.pushCursor).toBeTruthy()
    expect(state.lastHubId).toBe('home-hub')
    expect(state.lastSyncError).toBeUndefined()

    const res2 = await syncOnce({
      mirrorStore: mbpStore,
      statePath,
      config,
      authStore,
      device: { id: 'dev-mbp', name: 'MacBook Pro' },
      sessions: [],
      dailyEntries: [],
      skipLocalScan: true,
      timeoutMs: 1500,
    })
    expect(res2.ok).toBe(true)
    expect(res2.pulledBundles).toBe(0)
  })

  it('degrades gracefully offline without throwing and records lastSyncError', async () => {
    const dir = await makeTempDir()
    const statePath = join(dir, 'offline-state.json')
    const store = new MirrorStore(join(dir, 'offline-mirrors'))
    const unreachableUrl = 'http://localhost:1'

    const res = await syncOnce({
      mirrorStore: store,
      statePath,
      config: { hubs: [{ id: 'offline-hub', name: 'Offline', url: unreachableUrl }] },
      authStore: {
        version: 1,
        tokens: {
          'offline-hub': { hubId: 'offline-hub', url: unreachableUrl, deviceId: 'dev-a', syncToken: 'tok', registeredAt: '2026-04-10T00:00:00Z' },
        },
      },
      device: { id: 'dev-a', name: 'Laptop' },
      sessions: [],
      dailyEntries: [],
      skipLocalScan: true,
      timeoutMs: 800,
    })

    expect(res.ok).toBe(false)
    expect(res.error).toBeTruthy()
    const state = await readSyncState(statePath)
    expect(state.lastSyncError).toBeTruthy()
  })

  it('returns structured device_offline when proxying session-why for an offline device', async () => {
    const dir = await makeTempDir()
    const server = new HubServer({
      port: 0,
      host: '127.0.0.1',
      dataDir: join(dir, 'hub-data'),
    })
    servers.push(server)
    const { url } = await server.start()

    const reg = await fetch(`${url}/api/v1/devices/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${server.getPairingKey()}` },
      body: JSON.stringify({ id: 'dev-a', name: 'Laptop', fingerprint: 'fp-a' }),
    }).then(r => r.json() as Promise<{ syncToken: string }>)

    const why = await fetchRemoteSessionWhy('dev-offline', 'sess-1', {
      config: { hubs: [{ id: 'home', name: 'Home', url }] },
      authStore: {
        version: 1,
        tokens: {
          home: { hubId: 'home', url, deviceId: 'dev-a', syncToken: reg.syncToken, registeredAt: '2026-04-10T00:00:00Z' },
        },
      },
      timeoutMs: 1500,
    })

    expect(why.available).toBe(false)
    if (!why.available) {
      expect(why.reason).toBe('device_offline')
      expect(why.deviceId).toBe('dev-offline')
    }
  })

  it('syncs yield, optimize, and quota payloads end-to-end and proxies online session-why with token auth', async () => {
    const dir = await makeTempDir()
    const server = new HubServer({ port: 0, host: '127.0.0.1', dataDir: join(dir, 'hub-data') })
    servers.push(server)
    const { url } = await server.start()
    const pairingKey = server.getPairingKey()

    const regSource = await fetch(`${url}/api/v1/devices/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${pairingKey}` },
      body: JSON.stringify({ id: 'dev-src', name: 'Source Mac', fingerprint: 'fp-src' }),
    }).then(r => r.json() as Promise<{ syncToken: string }>)

    const regPeer = await fetch(`${url}/api/v1/devices/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${pairingKey}` },
      body: JSON.stringify({ id: 'dev-peer', name: 'Peer Mac', fingerprint: 'fp-peer' }),
    }).then(r => r.json() as Promise<{ syncToken: string }>)

    const workerAbort = new AbortController()
    const worker = runWhyWorker(workerAbort.signal, {
      config: { hubs: [{ id: 'home', name: 'Home', url }] },
      authStore: { version: 1, tokens: { home: { hubId: 'home', url, deviceId: 'dev-src', syncToken: regSource.syncToken, updatedAt: '2026-04-10T00:00:00Z' } } },
      resolveWhy: async (sessionId) => ({
        sessionId,
        title: 'Online Why Session',
        project: 'demo-proj',
        startedAt: '2026-04-10T08:00:00.000Z',
        endedAt: '2026-04-10T08:10:00.000Z',
        cost: 1.25,
        calls: 3,
        parts: { input: 0.25, output: 1.0, cacheRead: 0, cacheWrite: 0, webSearch: 0 },
        tokens: { input: 1000, output: 500, cacheRead: 0, cacheWrite: 0 },
        models: [{ model: 'claude-sonnet', cost: 1.25 }],
        helperCost: 0,
        helperCount: 0,
        median: 1.25,
        turns: [],
        findings: [],
        rules: { hotspotTopShare: 0.2, hotspotMedianX: 2, hotspotMinShare: 0.1, helperShare: 0.1, coordinationMinCalls: 5, coordinationToolShare: 0.75, rereadShare: 0.5, rereadMinCalls: 10, carryTokens: 10000, prefixTokens: 40000, idleMs: 60000, slowCallMs: 60000 },
        detailsOmitted: false,
        prWork: { opened: [], reviewRuns: [], reviewCost: 0 },
      }),
    })
    const unauthWhy = await fetch(`${url}/api/v1/why/poll`)
    expect(unauthWhy.status).toBe(401)

    const yieldRec: YieldSessionRecord = {
      sessionId: 'sess-src-1',
      deviceId: 'dev-src',
      provider: 'claude',
      accountId: 'acc-work',
      project: 'demo-proj',
      date: '2026-04-10',
      costUSD: 1.25,
      commits: 2,
      reverted: false,
      abandoned: false,
      updatedAt: '2026-04-10T08:10:00.000Z',
    }
    const optRec: OptimizeFindingRecord = {
      id: 'unused-mcp',
      kind: 'fix',
      title: '1 MCP server unused',
      summary: 'Never invoked in period',
      savingsUSD: 2.5,
      device: { id: 'dev-src', name: 'Source Mac' },
      local: false,
      computedAt: '2026-04-10T08:10:00.000Z',
    }
    const quotaRec: QuotaSnapshotRecord = {
      provider: 'codex',
      accountId: 'codex-work',
      accountLabel: 'Work Codex',
      deviceId: 'dev-src',
      deviceName: 'Source Mac',
      connection: 'connected',
      primary: { label: '5h', percent: 35, resetsAt: null },
      details: [{ label: '5h', percent: 35, resetsAt: null }],
      planLabel: 'Pro',
      updatedAt: '2026-04-10T08:10:00.000Z',
    }

    const srcStore = new MirrorStore(join(dir, 'src-mirrors'))
    const peerStore = new MirrorStore(join(dir, 'peer-mirrors'))

    const pushRes = await syncOnce({
      mirrorStore: srcStore,
      statePath: join(dir, 'src-state.json'),
      config: { hubs: [{ id: 'home', name: 'Home', url }] },
      authStore: { version: 1, tokens: { home: { hubId: 'home', url, deviceId: 'dev-src', syncToken: regSource.syncToken, registeredAt: '2026-04-10T00:00:00Z' } } },
      device: { id: 'dev-src', name: 'Source Mac' },
      sessions: [makeSession('sess-src-1', 'dev-src', 'Source Mac', '2026-04-10T08:00:00.000Z')],
      dailyEntries: [],
      yieldRecords: [yieldRec],
      optimizeFindings: [optRec],
      quotaSnapshots: [quotaRec],
      antigravityQuota: { windows: [{ label: 'Model · 5h', percent: 0.4, resetsAt: null }], updatedAt: new Date().toISOString() },
      zcodeQuota: { windows: [{ label: '5-hour', percent: 0.3, resetsAt: null, secret: 'never-send' }, { label: 'Weekly', percent: 0.7, resetsAt: null }], updatedAt: new Date().toISOString(), apiKey: 'never-send' },
      skipLocalScan: true,
    })
    expect(pushRes.ok).toBe(true)
    expect(pushRes.pushedYield).toBe(1)
    expect(pushRes.pushedOptimize).toBe(1)
    expect(pushRes.pushedQuota).toBe(3)

    // Peer pulls the bundle and receives Yield, Optimize, and Quota
    const pullRes = await syncOnce({
      mirrorStore: peerStore,
      statePath: join(dir, 'peer-state.json'),
      config: { hubs: [{ id: 'home', name: 'Home', url }] },
      authStore: { version: 1, tokens: { home: { hubId: 'home', url, deviceId: 'dev-peer', syncToken: regPeer.syncToken, registeredAt: '2026-04-10T00:00:00Z' } } },
      device: { id: 'dev-peer', name: 'Peer Mac' },
      sessions: [],
      dailyEntries: [],
      skipLocalScan: true,
    })
    expect(pullRes.ok).toBe(true)
    expect(await peerStore.readYieldRecords(['dev-src'])).toHaveLength(1)
    expect(await peerStore.readOptimizeFindings(['dev-src'])).toHaveLength(1)
    const quotas = await peerStore.readQuotaSnapshots(['dev-src'])
    expect(quotas).toHaveLength(3)
    expect(quotas.find(q => q.provider === 'antigravity')).toMatchObject({ accountId: 'antigravity-unidentified-dev-src', percentUnit: 'fraction', primary: { percent: 0.4 } })
    expect(quotas.find(q => q.provider === 'zcode')).toMatchObject({ accountId: 'zcode-unidentified-dev-src', percentUnit: 'fraction', details: [{ label: '5-hour', percent: 0.3, resetsAt: null }, { label: 'Weekly', percent: 0.7, resetsAt: null }] })
    expect(JSON.stringify(quotas)).not.toContain('never-send')
    expect(quotas.find(q => q.provider === 'codex')).toBeDefined()

    const sampleOptions = {
      mirrorStore: srcStore,
      statePath: join(dir, 'src-state.json'),
      config: { hubs: [{ id: 'home', name: 'Home', url }] },
      authStore: { version: 1 as const, tokens: { home: { hubId: 'home', url, deviceId: 'dev-src', syncToken: regSource.syncToken, registeredAt: '2026-04-10T00:00:00Z' } } },
      device: { id: 'dev-src', name: 'Source Mac' }, sessions: [], dailyEntries: [], skipLocalScan: true,
    }
    const invalid = await syncOnce({ ...sampleOptions, zcodeQuota: { windows: [{ label: 'secret-label', percent: 0.3, resetsAt: null }], updatedAt: new Date().toISOString() } })
    expect(invalid.pushedQuota).toBe(0)
    const staleSample = { windows: [{ label: '5-hour', percent: 0.3, resetsAt: null }], updatedAt: '2020-01-01T00:00:00.000Z' }
    const urgent = await syncOnce({ ...sampleOptions, urgent: true, zcodeQuota: staleSample })
    expect(urgent.pushedQuota).toBe(0)
    const stalePush = await syncOnce({ ...sampleOptions, zcodeQuota: staleSample })
    expect(stalePush.pushedQuota).toBe(1)
    expect((await server.store.readQuotaSnapshots(['dev-src'])).find(q => q.provider === 'zcode')).toMatchObject({ connection: 'stale', stale: true })

    // A successful desktop-derived sample survives the sync boundary and is
    // visible to the local account picker, without writing to the real home.
    const originalHome = process.env.HOME
    process.env.HOME = dir
    try {
      const accountId = 'zcode-abcdef123456'
      const observedAt = new Date().toISOString()
      const result = await syncOnce({ ...sampleOptions, zcodeQuota: {
        windows: [{ label: '5-hour', percent: 0.3, resetsAt: null }], updatedAt: observedAt, accountId,
      } })
      expect(result.ok).toBe(true)
      expect((await readAccountLog()).entries).toContainEqual(expect.objectContaining({ accountId, observedAt, deviceId: 'dev-src' }))
      const now = new Date()
      const payload = await buildMenubarPayloadForRange({ label: 'today', range: { start: now, end: now } }, {
        accounts: ['unattributed'], optimize: false, timeline: false,
        mirrorStore: srcStore, localDevice: { id: 'dev-src', name: 'Source Mac' },
      })
      expect(payload.availableAccounts).toContainEqual(expect.objectContaining({ id: accountId, provider: 'zcode' }))
      expect(JSON.stringify(payload.availableAccounts)).not.toContain('antigravity-unidentified-dev-src')
    } finally {
      if (originalHome === undefined) delete process.env.HOME
      else process.env.HOME = originalHome
    }


    // Online remote session-why succeeds through authenticated polling
    const onlineWhy = await fetchRemoteSessionWhy('dev-src', 'sess-src-1', {
      config: { hubs: [{ id: 'home', name: 'Home', url }] },
      authStore: { version: 1, tokens: { home: { hubId: 'home', url, deviceId: 'dev-peer', syncToken: regPeer.syncToken, registeredAt: '2026-04-10T00:00:00Z' } } },
    })
    expect(onlineWhy.available).toBe(true)
    if (onlineWhy.available) {
      expect((onlineWhy.payload as { cost?: number }).cost).toBe(1.25)
      expect((onlineWhy.payload as { title?: string }).title).toBe('')
    }

    // Once the Spoke worker stops, Hub degrades cleanly to device_offline (503)
    workerAbort.abort()
    await worker
    const offlineWhy = await fetchRemoteSessionWhy('dev-src', 'sess-src-1', {
      config: { hubs: [{ id: 'home', name: 'Home', url }] },
      authStore: { version: 1, tokens: { home: { hubId: 'home', url, deviceId: 'dev-peer', syncToken: regPeer.syncToken, registeredAt: '2026-04-10T00:00:00Z' } } },
    })
    expect(offlineWhy.available).toBe(false)
    if (!offlineWhy.available) {
      expect(offlineWhy.reason).toBe('device_offline')
    }
  })

  it('aborts immediately when AbortSignal is already triggered', async () => {
    const dir = await makeTempDir()
    const controller = new AbortController()
    controller.abort(new Error('sleep_deadline'))

    const res = await syncOnce({
      mirrorStore: new MirrorStore(join(dir, 'abort-mirrors')),
      statePath: join(dir, 'abort-state.json'),
      config: { hubs: [{ id: 'home', name: 'Home', url: 'http://localhost:1' }] },
      authStore: { version: 1, tokens: { home: { hubId: 'home', url: 'http://localhost:1', deviceId: 'dev-a', syncToken: 'tok', registeredAt: '2026-04-10T00:00:00Z' } } },
      device: { id: 'dev-a', name: 'Laptop' },
      signal: controller.signal,
      skipLocalScan: true,
    })
    expect(res.ok).toBe(false)
    expect(res.error).toBe('sync_aborted')
  })
})
