import { createRequire } from 'node:module'
import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'fs/promises'
import { tmpdir } from 'os'
import { join } from 'path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { clearMirrorSessionMemo, clipSessionToRange, dedupeCrossDeviceSessions, MirrorStore } from '../src/hub/mirror-store.js'
import { sanitizeOutboundSession, type SyncedSessionRecord } from '../src/hub/types.js'

function makeSyncedSession(overrides: Partial<SyncedSessionRecord> = {}): SyncedSessionRecord {
  return {
    sessionId: 'sess-1',
    project: 'codeburn',
    device: { id: 'dev-a', name: 'MacBook Pro' },
    account: { id: 'codex-111111111111', provider: 'codex', label: 'Personal' },
    firstTimestamp: '2026-12-08T10:00:00.000Z',
    lastTimestamp: '2026-12-08T10:30:00.000Z',
    updatedAt: '2026-12-08T10:35:00.000Z',
    totalCostUSD: 3.25,
    totalSavingsUSD: 0,
    totalInputTokens: 2000,
    totalOutputTokens: 800,
    totalReasoningTokens: 0,
    totalCacheReadTokens: 500,
    totalCacheWriteTokens: 0,
    apiCalls: 4,
    turns: [
      {
        userMessage: 'SUPER SECRET PROMPT BODY DO NOT SYNC',
        timestamp: '2026-12-08T10:00:00.000Z',
        sessionId: 'sess-1',
        category: 'coding',
        retries: 0,
        hasEdits: true,
        assistantCalls: [
          {
            provider: 'codex',
            model: 'gpt-5',
            usage: {
              inputTokens: 2000,
              outputTokens: 800,
              cacheCreationInputTokens: 0,
              cacheReadInputTokens: 500,
              cachedInputTokens: 500,
              reasoningTokens: 0,
              webSearchRequests: 0,
            },
            costUSD: 3.25,
            tools: ['Bash'],
            mcpTools: [],
            skills: [],
            subagentTypes: [],
            hasAgentSpawn: false,
            hasPlanMode: false,
            speed: 'standard',
            timestamp: '2026-12-08T10:00:00.000Z',
            bashCommands: ['curl -H "Authorization: Bearer sk-secret-123" https://api.example.com'],
            toolSequence: [[{ tool: 'Bash', command: 'export API_KEY=sk-secret-123' }]],
            deduplicationKey: 'dk-1',
          },
        ],
      },
    ],
    modelBreakdown: {},
    toolBreakdown: {},
    mcpBreakdown: {},
    bashBreakdown: {
      'git status': { calls: 2 },
      'API_KEY=sk-secret-123': { calls: 1 },
    },
    categoryBreakdown: {
      coding: { turns: 1, costUSD: 3.25, savingsUSD: 0, retries: 0, editTurns: 1, oneShotTurns: 1 },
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
    ...overrides,
  }
}

describe('MirrorStore & cross-device deduplication', () => {
  let root: string
  let store: MirrorStore

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'codeburn-mirrors-'))
    store = new MirrorStore(join(root, 'mirrors'))
  })

  afterEach(async () => {
    await rm(root, { recursive: true, force: true })
  })

  it('filters by the provider after clipping a mixed session to the requested window', async () => {
    const mixed = makeSyncedSession()
    const turn = mixed.turns[0]!
    const later = { ...turn.assistantCalls[0]!, timestamp: mixed.lastTimestamp, provider: 'hermes', deduplicationKey: 'later' }
    turn.assistantCalls.push(later)
    await store.upsertSessions('dev-a', [mixed])
    const range = { start: new Date('2026-12-08T10:15:00Z'), end: new Date('2026-12-08T11:00:00Z') }
    const selected = await store.readSessions(['dev-a'], range, undefined, 'hermes')
    expect(selected).toHaveLength(1)
    expect(selected[0]!.apiCalls).toBe(1)
    expect(await store.readSessions(['dev-a'], range, undefined, 'codex')).toEqual([])
  })

  it('deduplicates matching Hermes profile aliases already in a stored session, without removing repeated calls of one profile', async () => {
    const session = makeSyncedSession({ sessionId: 'local-123' })
    const call = session.turns[0]!.assistantCalls[0]!
    call.provider = 'hermes'
    call.deduplicationKey = 'hermes:code-dev:local-123'
    const alias = { ...structuredClone(call), deduplicationKey: 'hermes:code:local-123', hermesBillingChannel: 'zai' as const, account: { id: 'zcode-aaaaaaaaaaaa', provider: 'zcode', label: 'ZCode' } }
    const thirdAlias = { ...structuredClone(call), deduplicationKey: 'hermes:code-next:local-123' }
    session.turns[0]!.assistantCalls = [call, structuredClone(call), alias, thirdAlias]
    const path = join(root, 'mirrors', 'dev-a', 'sessions')
    await mkdir(path, { recursive: true })
    await writeFile(join(path, '2026-12.json'), JSON.stringify([session]))
    const [result] = await store.readSessions(['dev-a'])
    expect(result!.turns[0]!.assistantCalls).toHaveLength(2)
    expect(result!.apiCalls).toBe(2)
    expect(result!.totalCostUSD).toBe(6.5)
    expect(result!.turns[0]!.assistantCalls.some(c => c.hermesBillingChannel === 'zai')).toBe(true)
    await store.upsertSessions('dev-a', [session])
    const rows = JSON.parse(await readFile(join(path, '2026-12.json'), 'utf8')) as SyncedSessionRecord[]
    expect(rows[0]!.turns[0]!.assistantCalls).toHaveLength(2)
  })

  it('keeps Hermes observations distinct when their accounting evidence or observation identity differs', async () => {
    const session = makeSyncedSession({ sessionId: 'local-123' })
    const call = session.turns[0]!.assistantCalls[0]!
    call.provider = 'hermes'; call.deduplicationKey = 'hermes:code:local-123'
    const differentCost = { ...structuredClone(call), costUSD: 4, deduplicationKey: 'hermes:code-dev:local-123' }
    const differentRoute = { ...structuredClone(call), route: 'helper', deduplicationKey: 'hermes:code-dev:local-123' }
    const differentObservation = { ...structuredClone(call), deduplicationKey: 'hermes:code-dev:local-123:obs:1' }
    session.turns[0]!.assistantCalls.push(differentCost, differentRoute, differentObservation)
    const path = join(root, 'mirrors', 'dev-a', 'sessions')
    await mkdir(path, { recursive: true })
    await writeFile(join(path, '2026-12.json'), JSON.stringify([session]))
    const [result] = await store.readSessions(['dev-a'])
    expect(result!.turns[0]!.assistantCalls).toHaveLength(4)
  })

  it('reads legacy sessions without turns', async () => {
    const session = makeSyncedSession()
    delete (session as Partial<SyncedSessionRecord>).turns
    const path = join(root, 'mirrors', 'dev-a', 'sessions')
    await mkdir(path, { recursive: true })
    await writeFile(join(path, '2026-12.json'), JSON.stringify([session]))
    const [result] = await store.readSessions(['dev-a'])
    expect(result!.apiCalls).toBe(session.apiCalls)
    expect(result!.turns).toBeUndefined()
  })

  it('merges aliases from separate revisions while retaining a new observation', async () => {
    const old = makeSyncedSession({ sessionId: 'local-123' })
    const call = old.turns[0]!.assistantCalls[0]!
    call.provider = 'hermes'; call.deduplicationKey = 'hermes:code-dev:local-123'
    const newer = structuredClone(old)
    newer.turns[0]!.assistantCalls[0]!.deduplicationKey = 'hermes:code:local-123'
    newer.turns[0]!.assistantCalls.push({ ...structuredClone(call), deduplicationKey: 'hermes:code:local-123:obs:1', timestamp: '2026-12-08T10:01:00.000Z', costUSD: 1 })
    await store.upsertSessions('dev-a', [old])
    await store.upsertSessions('dev-a', [newer])
    const [result] = await store.readSessions(['dev-a'])
    expect(result!.turns.flatMap(t => t.assistantCalls)).toHaveLength(2)
    expect(result!.totalCostUSD).toBe(4.25)
  })

  it('strips prompts, sensitive bash arguments, and secret fields before persisting, and enforces 0700/0600 permissions', async () => {
    const dirty = {
      ...makeSyncedSession(),
      prompt: 'raw prompt',
      diff: '--- a/file\n+++ b/file',
      apiKey: 'sk-secret-999',
    } as unknown as SyncedSessionRecord

    await store.upsertSessions('dev-a', [dirty])

    const monthFile = join(root, 'mirrors', 'dev-a', 'sessions', '2026-12.json')
    const raw = await readFile(monthFile, 'utf-8')
    expect(raw).not.toContain('SUPER SECRET PROMPT BODY')
    expect(raw).not.toContain('sk-secret-123')
    expect(raw).not.toContain('sk-secret-999')
    expect(raw).not.toContain('--- a/file')

    const dirStat = await stat(join(root, 'mirrors', 'dev-a', 'sessions'))
    const fileStat = await stat(monthFile)
    expect(dirStat.isDirectory()).toBe(true)
    expect(fileStat.isFile()).toBe(true)
    // Windows stat exposes the read-only flag, not POSIX owner/group permissions.
    if (process.platform !== 'win32') {
      expect(dirStat.mode & 0o777).toBe(0o700)
      expect(fileStat.mode & 0o777).toBe(0o600)
    }

    const sanitized = sanitizeOutboundSession(dirty)
    expect(sanitized.turns[0]!.userMessage).toBe('')
    expect(sanitized.turns[0]!.assistantCalls[0]!.bashCommands).toEqual([])
    expect(sanitized.turns[0]!.assistantCalls[0]!.toolSequence?.[0]?.[0]?.command).toBeUndefined()
    expect(sanitized.bashBreakdown).toEqual({ git: { calls: 2 } })
  })

  it('rejects malformed runtime timestamps and enum values while retaining valid billing', () => {
    const session = makeSyncedSession()
    const call = session.turns[0]!.assistantCalls[0]! as unknown as Record<string, unknown>
    call.timestamp = { value: '2026-12-08T10:00:00Z' }
    call.costBasis = ['estimated']
    call.billing = 'subscription'
    ;(session as unknown as Record<string, unknown>).agentStartedAt = 'not-a-date'
    const safe = sanitizeOutboundSession(session)
    expect(safe.turns[0]!.assistantCalls[0]!.timestamp).toBe('')
    expect(safe.turns[0]!.assistantCalls[0]!.costBasis).toBeUndefined()
    expect(safe.turns[0]!.assistantCalls[0]!.billing).toBe('subscription')
    expect(safe.agentStartedAt).toBeUndefined()
  })

  it('preserves omitted quota providers as stale and clears on an explicit empty snapshot', async () => {
    const row = (provider: string) => ({ provider, accountId: `${provider}-id`, accountLabel: provider,
      deviceId: 'dev-a', connection: 'connected' as const, primary: { label: '5h', percent: 0.4, resetsAt: null },
      details: [], planLabel: null, updatedAt: '2026-12-08T10:00:00.000Z' })
    await store.writeQuotaSnapshots('dev-a', [row('antigravity'), row('codex')])
    await store.writeQuotaSnapshots('dev-a', [row('codex')])
    const rows = await store.readQuotaSnapshots(['dev-a'])
    expect(rows).toHaveLength(2)
    expect(rows.find(item => item.provider === 'antigravity')).toMatchObject({ stale: true, primary: { percent: 0.4 } })
    await store.writeQuotaSnapshots('dev-a', [])
    expect(await store.readQuotaSnapshots(['dev-a'])).toEqual([])
  })

  it('performs concurrent idempotent upserts keeping newer updatedAt', async () => {
    const older = makeSyncedSession({ totalCostUSD: 2.0, updatedAt: '2026-12-08T10:10:00.000Z' })
    const newer = makeSyncedSession({ totalCostUSD: 5.5, updatedAt: '2026-12-08T10:50:00.000Z' })

    await Promise.all([
      store.upsertSessions('dev-a', [newer]),
      store.upsertSessions('dev-a', [older]),
    ])

    const read = await store.readSessions(['dev-a'])
    expect(read).toHaveLength(1)
    expect(read[0]!.totalCostUSD).toBe(5.5)
  })

  it('preserves a cross-month session when a forced sync sends its clipped suffix', async () => {
    const seed = makeSyncedSession()
    const turn = seed.turns[0]!
    const call = turn.assistantCalls[0]!
    const original = makeSyncedSession({ firstTimestamp: '2026-06-21T00:00:00Z', lastTimestamp: '2026-09-28T00:00:00Z', updatedAt: '2026-09-28T00:00:00Z', apiCalls: 2, turns: [
      { ...turn, timestamp: '2026-06-21T00:00:00Z', assistantCalls: [{ ...call, timestamp: '2026-06-21T00:00:00Z', deduplicationKey: 'early' }] },
      { ...turn, timestamp: '2026-09-28T00:00:00Z', assistantCalls: [{ ...call, timestamp: '2026-09-28T00:00:00Z', deduplicationKey: 'late' }] },
    ] })
    const suffix = clipSessionToRange(original, Date.parse('2026-09-10T00:00:00Z'), Date.parse('2026-12-10T00:00:00Z'))!
    await store.upsertSessions('dev-a', [original], '2026-12-01T00:00:00Z')
    await store.upsertSessions('dev-a', [suffix], '2026-12-10T00:00:00Z')
    const rows = await store.readSessions(['dev-a'])
    expect(rows).toHaveLength(1)
    expect(rows[0]!.turns.flatMap(t => t.assistantCalls).map(c => c.deduplicationKey)).toEqual(['early', 'late'])
    const pull = await store.readSessionsByMonth('dev-a')
    expect(Object.values(pull).flat()).toHaveLength(1)
  })

  it('unions a later suffix continuation and forwards the complete session at the new cursor', async () => {
    const seed = makeSyncedSession()
    const turn = seed.turns[0]!, call = turn.assistantCalls[0]!
    const makeTurn = (timestamp: string, key: string) => ({ ...turn, timestamp, assistantCalls: [{ ...call, timestamp, deduplicationKey: key }] })
    const old = makeSyncedSession({ firstTimestamp: '2026-06-21T00:00:00Z', lastTimestamp: '2026-09-28T00:00:00Z', updatedAt: '2026-09-28T00:00:00Z', account: { id: 'unattributed', label: 'unattributed', provider: 'codex' }, turns: [makeTurn('2026-06-21T00:00:00Z', 'early'), makeTurn('2026-09-28T00:00:00Z', 'same')] })
    const later = makeSyncedSession({ firstTimestamp: '2026-09-28T00:00:00Z', lastTimestamp: '2026-10-01T00:00:00Z', updatedAt: '2026-10-01T00:00:00Z', turns: [makeTurn('2026-09-28T00:00:00Z', 'same'), makeTurn('2026-10-01T00:00:00Z', 'new')] })
    await store.upsertSessions('dev-a', [old], '2026-12-01T00:00:00Z')
    await store.upsertSessions('dev-a', [later], '2026-12-10T00:00:00Z')
    const [merged] = await store.readSessions(['dev-a'])
    expect(merged!.turns.flatMap(t => t.assistantCalls).map(c => c.deduplicationKey)).toEqual(['early', 'same', 'new'])
    expect(merged!.apiCalls).toBe(3)
    expect(merged!.account?.id).toBe('codex-111111111111')
    const updated = Object.values(await store.readSessionsByMonth('dev-a', '2026-12-09T00:00:00Z')).flat()
    expect(updated).toHaveLength(1)
    expect(updated[0]!.apiCalls).toBe(3)
    await store.upsertSessions('dev-a', [later], '2026-12-11T00:00:00Z')
    expect((await store.readSessions(['dev-a']))[0]!.apiCalls).toBe(3)
  })

  it('reconciles legacy shadow shards before range clipping and incremental replica reads', async () => {
    const seed = makeSyncedSession()
    const turn = seed.turns[0]!, call = turn.assistantCalls[0]!
    const makeTurn = (timestamp: string, key: string) => ({ ...turn, timestamp, assistantCalls: [{ ...call, timestamp, deduplicationKey: key }] })
    const full = makeSyncedSession({ firstTimestamp: '2026-06-21T00:00:00Z', lastTimestamp: '2026-09-28T00:00:00Z', updatedAt: '2026-09-28T00:00:00Z', turns: [makeTurn('2026-06-21T00:00:00Z', 'early'), makeTurn('2026-09-28T00:00:00Z', 'shared')] })
    const short = makeSyncedSession({ firstTimestamp: '2026-09-28T00:00:00Z', lastTimestamp: '2026-09-28T00:00:00Z', updatedAt: '2026-10-01T00:00:00Z', apiCalls: 1, turns: [makeTurn('2026-09-28T00:00:00Z', 'shared')] })
    const path = join(store.rootDir, 'dev-a', 'sessions')
    await mkdir(path, { recursive: true })
    await writeFile(join(path, '2026-06.json'), JSON.stringify([{ ...full, _hubReceivedAt: '2026-12-01T00:00:00Z' }]))
    await writeFile(join(path, '2026-09.json'), JSON.stringify([{ ...short, _hubReceivedAt: '2026-12-10T00:00:00Z' }]))
    const rows = await store.readSessions(['dev-a'])
    expect(rows).toHaveLength(1)
    expect(rows[0]!.turns.flatMap(t => t.assistantCalls).map(c => c.deduplicationKey)).toEqual(['early', 'shared'])
    const early = await store.readSessions(['dev-a'], { start: new Date('2026-06-01'), end: new Date('2026-07-01') })
    expect(early[0]!.turns[0]!.assistantCalls[0]!.deduplicationKey).toBe('early')
    const delta = Object.values(await store.readSessionsByMonth('dev-a', '2026-12-09T00:00:00Z')).flat()
    expect(delta).toHaveLength(1)
    expect(delta[0]!.turns).toHaveLength(2)
    const replica = new MirrorStore(join(root, 'replica'))
    await replica.upsertSessions('dev-a', [short])
    await replica.upsertSessions('dev-a', delta)
    expect(await replica.readSessions(['dev-a'])).toHaveLength(1)
    expect((await replica.readSessions(['dev-a']))[0]!.turns).toHaveLength(2)
  })

  it('keeps same-timestamp distinct calls and refuses to overwrite a damaged shard', async () => {
    const seed = makeSyncedSession(), turn = seed.turns[0]!, call = turn.assistantCalls[0]!
    const t = '2026-09-28T00:00:00Z'
    const first = makeSyncedSession({ firstTimestamp: '2026-06-21T00:00:00Z', lastTimestamp: t, turns: [{ ...turn, timestamp: '2026-06-21T00:00:00Z', assistantCalls: [{ ...call, timestamp: '2026-06-21T00:00:00Z', deduplicationKey: 'early' }, { ...call, timestamp: t, deduplicationKey: 'same-time-a' }] }] })
    const suffix = makeSyncedSession({ firstTimestamp: t, lastTimestamp: t, turns: [{ ...turn, timestamp: t, assistantCalls: [{ ...call, timestamp: t, deduplicationKey: 'same-time-a' }, { ...call, timestamp: t, deduplicationKey: 'same-time-b' }] }] })
    await store.upsertSessions('dev-a', [first])
    await store.upsertSessions('dev-a', [suffix])
    expect((await store.readSessions(['dev-a']))[0]!.apiCalls).toBe(3)
    const corrupt = join(store.rootDir, 'dev-a', 'sessions', '2026-08.json')
    await writeFile(corrupt, '{broken')
    await expect(store.upsertSessions('dev-a', [suffix])).rejects.toThrow()
    expect(await readFile(corrupt, 'utf8')).toBe('{broken')
  })

  it('reconciles a repriced keyless tail by stable call identity without duplicating it', async () => {
    const seed = makeSyncedSession(), turn = seed.turns[0]!, call = seed.turns[0]!.assistantCalls[0]!
    const earlyTime = '2026-06-21T00:00:00Z', tailTime = '2026-09-28T00:00:00Z'
    const old = makeSyncedSession({ firstTimestamp: earlyTime, lastTimestamp: tailTime, updatedAt: '2026-09-28T00:00:00Z', turns: [
      { ...turn, timestamp: earlyTime, assistantCalls: [{ ...call, timestamp: earlyTime, deduplicationKey: '' }] },
      { ...turn, timestamp: tailTime, assistantCalls: [{ ...call, timestamp: tailTime, deduplicationKey: '', costUSD: 4 }] },
    ] })
    const revised = makeSyncedSession({ firstTimestamp: tailTime, lastTimestamp: tailTime, updatedAt: '2026-10-01T00:00:00Z', turns: [
      { ...turn, timestamp: tailTime, assistantCalls: [{ ...call, timestamp: tailTime, deduplicationKey: '', costUSD: 7 }] },
    ] })
    await store.upsertSessions('dev-a', [old])
    await store.upsertSessions('dev-a', [revised])
    const [result] = await store.readSessions(['dev-a'])
    expect(result!.apiCalls).toBe(2)
    expect(result!.totalCostUSD).toBeCloseTo(10.25)
    expect(result!.turns[1]!.assistantCalls[0]!.costUSD).toBe(7)
  })

  it('applies a same-timestamp priced suffix correction without losing the earlier prefix', async () => {
    const seed = makeSyncedSession(), turn = seed.turns[0]!, call = seed.turns[0]!.assistantCalls[0]!
    const early = '2026-06-21T00:00:00Z', tail = '2026-09-28T00:00:00Z'
    const full = makeSyncedSession({ firstTimestamp: early, lastTimestamp: tail, updatedAt: tail, turns: [
      { ...turn, timestamp: early, assistantCalls: [{ ...call, timestamp: early, deduplicationKey: 'early' }] },
      { ...turn, timestamp: tail, assistantCalls: [{ ...call, timestamp: tail, deduplicationKey: 'tail', costUSD: 0, costBasis: 'unpriced' }] },
    ] })
    const suffix = makeSyncedSession({ firstTimestamp: tail, lastTimestamp: tail, updatedAt: tail, turns: [
      { ...turn, timestamp: tail, assistantCalls: [{ ...call, timestamp: tail, deduplicationKey: 'tail', costUSD: 7, costBasis: 'calculated' }] },
    ] })
    await store.upsertSessions('dev-a', [full], '2026-12-10T00:00:00Z')
    await store.upsertSessions('dev-a', [suffix], '2026-12-11T00:00:00Z')
    const [result] = await store.readSessions(['dev-a'])
    expect(result!.apiCalls).toBe(2)
    expect(result!.firstTimestamp).toBe(early)
    expect(result!.turns[1]!.assistantCalls[0]!.costUSD).toBe(7)
    expect(result!.totalCostUSD).toBeCloseTo(10.25)
  })

  it('updates Hermes cost provenance at the same source timestamp without changing amounts', async () => {
    const estimated = makeSyncedSession({ totalEstimatedCostUSD: 3.25 })
    const call = estimated.turns[0]!.assistantCalls[0]!
    call.provider = 'hermes'
    call.costBasis = 'estimated'
    call.isEstimated = true
    const corrected = structuredClone(estimated)
    delete corrected.totalEstimatedCostUSD
    delete corrected.turns[0]!.assistantCalls[0]!.isEstimated
    corrected.turns[0]!.assistantCalls[0]!.costBasis = 'calculated'
    await store.upsertSessions('dev-a', [estimated], '2026-12-10T00:00:00Z')
    await store.upsertSessions('dev-a', [corrected], '2026-12-11T00:00:00Z')
    const [stored] = await store.readSessions(['dev-a'])
    expect(stored!.totalCostUSD).toBe(3.25)
    expect(stored!.totalEstimatedCostUSD).toBeUndefined()
    expect(stored!.turns[0]!.assistantCalls[0]!.costBasis).toBe('calculated')
    const delta = Object.values(await store.readSessionsByMonth('dev-a', '2026-12-10T12:00:00Z')).flat()
    expect(delta).toHaveLength(1)
    expect(delta[0]!.turns[0]!.assistantCalls[0]!.costBasis).toBe('calculated')
  })

  it('enriches an equal-time Hermes suffix without changing the full session cost', async () => {
    const seed = makeSyncedSession(), turn = seed.turns[0]!, call = turn.assistantCalls[0]!
    const early = '2026-06-21T00:00:00Z', tail = '2026-09-28T00:00:00Z'
    const full = makeSyncedSession({ firstTimestamp: early, lastTimestamp: tail, updatedAt: tail, turns: [
      { ...turn, timestamp: early, assistantCalls: [{ ...call, provider: 'hermes', timestamp: early, deduplicationKey: 'early' }] },
      { ...turn, timestamp: tail, assistantCalls: [{ ...call, provider: 'hermes', timestamp: tail, deduplicationKey: 'tail' }] },
    ] })
    const suffix = makeSyncedSession({ firstTimestamp: tail, lastTimestamp: tail, updatedAt: tail, turns: [
      { ...turn, timestamp: tail, assistantCalls: [{ ...call, provider: 'hermes', timestamp: tail, deduplicationKey: 'tail', hermesBillingChannel: 'openai-codex', account: { id: 'codex-aaaaaaaaaaaa', provider: 'codex', label: 'Private alias' }, costUSD: 999 }] },
    ] })
    await store.upsertSessions('dev-a', [full])
    await store.upsertSessions('dev-a', [suffix])
    const [result] = await store.readSessions(['dev-a'])
    expect(result!.turns.flatMap(t => t.assistantCalls)).toHaveLength(2)
    expect(result!.totalCostUSD).toBe(full.totalCostUSD)
    expect(result!.turns[1]!.assistantCalls[0]).toMatchObject({ costUSD: call.costUSD, hermesBillingChannel: 'openai-codex', account: { id: 'codex-aaaaaaaaaaaa', provider: 'codex', label: 'codex-aaaaaa' } })
  })

  it('preserves repeated keyless calls at the same timestamp by occurrence', async () => {
    const seed = makeSyncedSession(), turn = seed.turns[0]!, call = seed.turns[0]!.assistantCalls[0]!
    const early = '2026-06-21T00:00:00Z', tail = '2026-09-28T00:00:00Z'
    const old = makeSyncedSession({ firstTimestamp: early, lastTimestamp: tail, turns: [
      { ...turn, timestamp: early, assistantCalls: [{ ...call, timestamp: early, deduplicationKey: '' }] },
      { ...turn, timestamp: tail, assistantCalls: [{ ...call, timestamp: tail, deduplicationKey: '' }] },
    ] })
    const suffix = makeSyncedSession({ firstTimestamp: tail, lastTimestamp: tail, turns: [
      { ...turn, timestamp: tail, assistantCalls: [{ ...call, timestamp: tail, deduplicationKey: '' }, { ...call, timestamp: tail, deduplicationKey: '' }] },
    ] })
    await store.upsertSessions('dev-a', [old])
    await store.upsertSessions('dev-a', [suffix])
    expect((await store.readSessions(['dev-a']))[0]!.apiCalls).toBe(3)
  })

  it('does not combine same-id sessions from different devices or providers', async () => {
    const codex = makeSyncedSession()
    const claude = structuredClone(codex)
    claude.turns[0]!.assistantCalls[0]!.provider = 'claude'
    claude.account = { id: 'claude-1', provider: 'claude', label: 'Claude' }
    const otherDevice = { ...codex, device: { id: 'dev-b', name: 'Other' } }
    const otherSession = { ...codex, sessionId: 'another' }
    await store.upsertSessions('dev-a', [codex, claude, otherSession])
    await store.upsertSessions('dev-b', [otherDevice])
    const rows = await store.readSessions(['dev-a', 'dev-b'])
    expect(rows).toHaveLength(4)
    expect(rows.filter(s => s.device?.id === 'dev-a')).toHaveLength(3)
  })

  it('rejects an ambiguous undated continuation without changing the stored session', async () => {
    const old = makeSyncedSession()
    await store.upsertSessions('dev-a', [old])
    const oldFile = join(store.rootDir, 'dev-a', 'sessions', '2026-12.json')
    const before = await readFile(oldFile, 'utf8')
    const newer = structuredClone(old)
    newer.turns[0]!.timestamp = ''
    newer.turns[0]!.assistantCalls[0]!.timestamp = ''
    newer.turns[0]!.assistantCalls[0]!.deduplicationKey = 'new-unknown'
    await expect(store.upsertSessions('dev-a', [newer])).rejects.toThrow(/undated/)
    expect(await readFile(oldFile, 'utf8')).toBe(before)
  })

  it('keeps the Hub ingestion watermark internal while using it for incremental reads', async () => {
    const receivedAt = '2026-12-09T10:00:00.000Z'
    await store.upsertSessions('dev-a', [makeSyncedSession()], receivedAt)
    const raw = await readFile(join(store.rootDir, 'dev-a', 'sessions', '2026-12.json'), 'utf8')
    expect(JSON.parse(raw)[0]._hubReceivedAt).toBe(receivedAt)
    const all = await store.readSessions(['dev-a'])
    const ranged = await store.readSessions(['dev-a'], {
      start: new Date('2026-12-08T00:00:00.000Z'), end: new Date('2026-12-09T00:00:00.000Z'),
    })
    const delta = await store.readSessionsByMonth('dev-a', '2026-12-09T09:00:00.000Z')
    expect(all[0]).not.toHaveProperty('_hubReceivedAt')
    expect(ranged[0]).not.toHaveProperty('_hubReceivedAt')
    expect(delta['2026-12'][0]).not.toHaveProperty('_hubReceivedAt')
    expect(await store.readSessionsByMonth('dev-a', receivedAt)).toEqual({})
  })

  it('deduplicates identical cross-device session copies by content fingerprint while keeping distinct sessions', () => {
    const copyA = makeSyncedSession({
      sessionId: 'shared-1',
      device: { id: 'dev-a', name: 'MBP' },
      updatedAt: '2026-12-08T10:30:00.000Z',
    })
    const copyB = makeSyncedSession({
      sessionId: 'shared-1',
      device: { id: 'dev-b', name: 'Home' },
      updatedAt: '2026-12-08T10:40:00.000Z',
    })
    const distinct = makeSyncedSession({
      sessionId: 'unique-2',
      device: { id: 'dev-b', name: 'Home' },
      totalInputTokens: 9999,
    })

    const { sessions, dedupedCount } = dedupeCrossDeviceSessions([copyA, copyB, distinct], 'dev-a')
    expect(dedupedCount).toBe(1)
    expect(sessions).toHaveLength(2)
    expect(sessions.find(s => s.sessionId === 'shared-1')?.device?.id).toBe('dev-a')
  })

  it('rejects path-traversal deviceIds', async () => {
    await expect(store.upsertSessions('../escape', [makeSyncedSession()])).rejects.toThrow(/Invalid deviceId/)
  })

  it('reads cross-month sessions and clips calls strictly to the requested range', async () => {
    const baseCall = makeSyncedSession().turns[0]!.assistantCalls[0]!
    const crossMonth = makeSyncedSession({
      sessionId: 'cross-month-1',
      firstTimestamp: '2026-01-31T23:50:00.000Z',
      lastTimestamp: '2026-02-01T00:20:00.000Z',
      updatedAt: '2026-02-01T00:25:00.000Z',
      totalCostUSD: 7.0,
      totalInputTokens: 3000,
      totalOutputTokens: 1200,
      apiCalls: 2,
      turns: [
        {
          userMessage: '',
          timestamp: '2026-01-31T23:50:00.000Z',
          sessionId: 'cross-month-1',
          category: 'coding',
          retries: 0,
          hasEdits: true,
          assistantCalls: [
            {
              ...baseCall,
              timestamp: '2026-01-31T23:55:00.000Z',
              costUSD: 2.0,
              usage: { ...baseCall.usage, inputTokens: 1000, outputTokens: 400 },
            },
            {
              ...baseCall,
              timestamp: '2026-02-01T00:15:00.000Z',
              costUSD: 5.0,
              usage: { ...baseCall.usage, inputTokens: 2000, outputTokens: 800 },
            },
          ],
        },
      ],
    })

    await store.upsertSessions('dev-a', [crossMonth])

    // Querying strictly in February must still discover the session stored in 2026-01.json
    // and clip its totals down to the February call only ($5.00, 1 call, 2000 input tokens).
    const febSessions = await store.readSessions(['dev-a'], {
      start: new Date('2026-02-01T00:00:00.000Z'),
      end: new Date('2026-02-28T23:59:59.999Z'),
    })
    expect(febSessions).toHaveLength(1)
    expect(febSessions[0]!.sessionId).toBe('cross-month-1')
    expect(febSessions[0]!.apiCalls).toBe(1)
    expect(febSessions[0]!.totalCostUSD).toBeCloseTo(5.0, 6)
    expect(febSessions[0]!.totalInputTokens).toBe(2000)
    expect(febSessions[0]!.totalOutputTokens).toBe(800)
    expect(febSessions[0]!.turns).toHaveLength(1)
    expect(febSessions[0]!.turns[0]!.assistantCalls).toHaveLength(1)
    expect(febSessions[0]!.turns[0]!.assistantCalls[0]!.timestamp).toBe('2026-02-01T00:15:00.000Z')
  })
})

describe('shared mirror location index', () => {
  it('preserves cross-month variants, updates and damaged-index fallback without storing session content', async () => {
    const root = await mkdtemp(join(tmpdir(), 'codeburn-index-'))
    try {
      const dir = join(root, 'dev-a', 'sessions')
      await mkdir(dir, { recursive: true })
      const old = makeSyncedSession({ sessionId: 'private-session-id', firstTimestamp: '2026-11-30T23:00:00.000Z', lastTimestamp: '2026-11-30T23:30:00.000Z' })
      old.turns[0]!.timestamp = '2026-11-30T23:00:00.000Z'
      old.turns[0]!.assistantCalls[0]!.timestamp = old.turns[0]!.timestamp
      const next = structuredClone(old)
      next.firstTimestamp = '2026-12-08T10:00:00.000Z'
      next.lastTimestamp = '2026-12-08T10:30:00.000Z'
      next.turns[0]!.timestamp = next.firstTimestamp
      next.turns[0]!.assistantCalls[0]!.timestamp = next.firstTimestamp
      next.turns[0]!.assistantCalls[0]!.deduplicationKey = 'different-call'
      await writeFile(join(dir, '2026-11.json'), JSON.stringify([old]))
      await writeFile(join(dir, '2026-12.json'), JSON.stringify([next]))
      const range = { start: new Date('2026-12-01T00:00:00Z'), end: new Date('2026-12-31T23:59:59Z') }
      const store = new MirrorStore(root)
      // Compute the legacy result by forcing SQLite to reject its index file.
      const index = join(root, '.session-locations-v4.sqlite')
      await writeFile(index, 'broken index')
      const expected = await store.readSessions(['dev-a'], range)
      await rm(index)
      clearMirrorSessionMemo()
      expect(await store.readSessions(['dev-a'], range)).toEqual(expected)
      expect(await new MirrorStore(root).readSessions(['dev-a'], range)).toEqual(expected)
      expect(await store.readSessions(['dev-a'], range, undefined, 'hermes')).toEqual([])
      expect(await store.readSessions(['dev-a'], range, undefined, 'codex')).toEqual(expected)
      const altered = await store.readSessions(['dev-a'], range)
      altered[0]!.project = 'caller changed this copy'
      expect(await new MirrorStore(root).readSessions(['dev-a'], range)).toEqual(expected)
      const readSpy = vi.spyOn(store, 'readSessions')
      const evidence = await store.readSessionAccountEvidence(['dev-a'])
      expect(evidence).toEqual([{ device: 'dev-a', provider: 'codex', account: 'codex-111111111111' }])
      const reads = readSpy.mock.calls.length
      await writeFile(join(root, 'sync-state.json'), '{"cursor":"new"}')
      expect(await store.readSessionAccountEvidence(['dev-a'])).toEqual(evidence)
      expect(readSpy.mock.calls.length).toBe(reads)
      readSpy.mockRestore()
      const completeFirst = await store.readSessions(['dev-a'])
      completeFirst[0]!.project = 'mutated by caller'
      const completeSecond = await new MirrorStore(root).readSessions(['dev-a'])
      expect(completeSecond[0]!.project).not.toBe('mutated by caller')
      const dbBytes = await readFile(index)
      expect(dbBytes.includes(Buffer.from('private-session-id'))).toBe(false)
      expect(dbBytes.includes(Buffer.from('SUPER SECRET PROMPT'))).toBe(false)
      expect(dbBytes.includes(Buffer.from('sk-secret'))).toBe(false)
      const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite')
      // A readable database can have a valid row count and offsets while its
      // time bounds silently exclude a matching session. Test corruption from
      // a different process, then verify fallback and a subsequent rebuild.
      execFileSync(process.execPath, ['--disable-warning=ExperimentalWarning', '-e', `
        const { DatabaseSync } = require('node:sqlite');
        const db = new DatabaseSync(process.argv[1]);
        db.exec("UPDATE locations SET first = 0, last = 0");
        db.close();
      `, index])
      clearMirrorSessionMemo()
      expect(await store.readSessions(['dev-a'], range)).toEqual(expected)
      const retired = new DatabaseSync(index)
      expect(retired.prepare('SELECT COUNT(*) AS n FROM shards').get()!.n).toBe(0)
      retired.close()
      clearMirrorSessionMemo()
      expect(await new MirrorStore(root).readSessions(['dev-a'], range)).toEqual(expected)
      const rebuilt = new DatabaseSync(index)
      expect(rebuilt.prepare('SELECT COUNT(*) AS n FROM shards').get()!.n).toBe(2)
      rebuilt.exec("UPDATE locations SET first = 0, last = 0")
      rebuilt.close()
      clearMirrorSessionMemo()
      expect(await store.readSessions(['dev-a'], range)).toEqual(expected)
      clearMirrorSessionMemo()
      expect(await store.readSessions(['dev-a'], range)).toEqual(expected)
      const db = new DatabaseSync(index)
      db.exec("DELETE FROM locations WHERE shard = '2026-11.json'")
      db.close()
      clearMirrorSessionMemo()
      expect(await store.readSessions(['dev-a'], range)).toEqual(expected)
      await rm(index)
      clearMirrorSessionMemo()
      expect(await store.readSessions(['dev-a'], range)).toEqual(expected)
      next.turns[0]!.assistantCalls[0]!.costUSD = 8
      await writeFile(join(dir, '2026-12.json'), JSON.stringify([next]))
      const changedFull = await new MirrorStore(root).readSessions(['dev-a'])
      expect(changedFull[0]!.turns.some(t => t.assistantCalls.some(c => c.costUSD === 8))).toBe(true)
      const changed = await new MirrorStore(root).readSessions(['dev-a'], range)
      await rm(index)
      await writeFile(index, 'broken index')
      clearMirrorSessionMemo()
      expect(changed).toEqual(await store.readSessions(['dev-a'], range))
    } finally { await rm(root, { recursive: true, force: true }) }
  })

  it('fingerprints replacement of an existing mirror file', async () => {
    const root = await mkdtemp(join(tmpdir(), 'codeburn-index-'))
    try {
      const dir = join(root, 'dev-a', 'sessions')
      await mkdir(dir, { recursive: true })
      const path = join(dir, '2026-12.json')
      await writeFile(path, '[]')
      const store = new MirrorStore(root)
      const before = await store.sourceFingerprint()
      await writeFile(path, '[1]')
      expect(await store.sourceFingerprint()).not.toBe(before)
    } finally { await rm(root, { recursive: true, force: true }) }
  })
})

it('counts a confirmed Claude transcript prefix once across linked devices and preserves divergent usage', () => {
  const first = makeSyncedSession({ apiCalls: 1, account: { id: 'claude-a', provider: 'claude', label: 'Claude' } })
  first.turns[0]!.assistantCalls[0]!.provider = 'claude'
  const longer = structuredClone(first)
  longer.device = { id: 'dev-b', name: 'Second' }
  longer.lastTimestamp = '2026-12-10T10:00:00.000Z'
  longer.turns[0]!.assistantCalls.push({ ...longer.turns[0]!.assistantCalls[0]!, deduplicationKey: 'dk-2', timestamp: longer.lastTimestamp })
  longer.totalInputTokens *= 2
  longer.totalCostUSD *= 2
  longer.apiCalls++
  const devices = ['dev-a', 'dev-b']
  expect(dedupeCrossDeviceSessions([first, longer], 'dev-a').sessions).toHaveLength(2)
  for (const data of [[first, longer], [longer, first]]) {
    const result = dedupeCrossDeviceSessions(data, 'dev-a', devices)
    expect(result.sessions).toEqual([longer])
    expect(result.crossDeviceDuplicates).toEqual([first])
  }
  // Merging a copied transcript can change the storage order of identical requests.
  const reordered = structuredClone(longer)
  reordered.device = first.device
  reordered.turns[0]!.assistantCalls.reverse()
  expect(dedupeCrossDeviceSessions([longer, reordered], 'dev-a', devices).sessions).toEqual([reordered])
  const other = structuredClone(first)
  other.device = longer.device
  other.turns[0]!.assistantCalls[0]!.deduplicationKey = 'different-request'
  expect(dedupeCrossDeviceSessions([first, other], 'dev-a', devices).sessions).toHaveLength(2)
  for (const field of ['account', 'key', 'tokens', 'cost', 'device']) {
    const conflict = structuredClone(first)
    const call = conflict.turns[0]!.assistantCalls[0]!
    if (field === 'account') conflict.account.id = 'claude-b'
    if (field === 'key') call.deduplicationKey = 'dk-3'
    if (field === 'tokens') call.usage.cacheReadInputTokens++
    if (field === 'cost') call.costUSD = 0
    if (field === 'device') conflict.device.id = 'unlinked'
    expect(dedupeCrossDeviceSessions([longer, conflict], 'dev-a', devices).sessions).toHaveLength(2)
  }
})
