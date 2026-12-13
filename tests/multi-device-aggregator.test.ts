import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest'

import { aggregateProjectsIntoDays } from '../src/day-aggregator.js'
import { applyDailyAccountRules, applyDailyAccountRulesByDate, assignAntigravityFallbackDay, currentTzKey, mergeDayEntries } from '../src/daily-cache.js'
import { MirrorStore } from '../src/hub/mirror-store.js'
import { buildDurablePeriod, buildMenubarPayloadForRange, buildPeriodData, reconcileDuplicateDaySlices } from '../src/usage-aggregator.js'
import type { ProjectSummary, SessionSummary } from '../src/types.js'
import * as parser from '../src/parser.js'
import * as dailyCache from '../src/daily-cache.js'
import * as configModule from '../src/config.js'
import { applyAccounts } from '../src/account-resolver.js'
import { harnessAccount, projectHarnessDays, projectHarnessSessions } from '../src/harness-accounts.js'

function makeSession(opts: {
  sessionId: string
  project: string
  projectPath: string
  provider: 'claude' | 'codex'
  model: string
  costUSD: number
  timestamp: string
  device: { id: string; name: string }
  account: { id: string; provider: string; label: string }
}): SessionSummary {
  return {
    sessionId: opts.sessionId,
    project: opts.project,
    projectPath: opts.projectPath,
    workingDirectory: opts.projectPath,
    device: opts.device,
    account: opts.account,
    firstTimestamp: opts.timestamp,
    lastTimestamp: opts.timestamp,
    totalCostUSD: opts.costUSD,
    totalSavingsUSD: 0,
    totalInputTokens: 1000,
    totalOutputTokens: 500,
    totalReasoningTokens: 0,
    totalCacheReadTokens: 200,
    totalCacheWriteTokens: 0,
    apiCalls: 1,
    turns: [
      {
        userMessage: '',
        timestamp: opts.timestamp,
        sessionId: opts.sessionId,
        category: 'coding',
        retries: 0,
        hasEdits: true,
        assistantCalls: [
          {
            provider: opts.provider,
            model: opts.model,
            usage: {
              inputTokens: 1000,
              outputTokens: 500,
              cacheCreationInputTokens: 0,
              cacheReadInputTokens: 200,
              cachedInputTokens: 200,
              reasoningTokens: 0,
              webSearchRequests: 0,
            },
            costUSD: opts.costUSD,
            tools: ['Edit'],
            mcpTools: [],
            skills: [],
            subagentTypes: [],
            hasAgentSpawn: false,
            hasPlanMode: false,
            speed: 'standard',
            timestamp: opts.timestamp,
            bashCommands: [],
          },
        ],
      },
    ],
    modelBreakdown: {
      [opts.model]: {
        calls: 1,
        costUSD: opts.costUSD,
        savingsUSD: 0,
        tokens: {
          inputTokens: 1000,
          outputTokens: 500,
          cacheCreationInputTokens: 0,
          cacheReadInputTokens: 200,
          cachedInputTokens: 200,
          reasoningTokens: 0,
          webSearchRequests: 0,
        },
      },
    },
    toolBreakdown: { Edit: { calls: 1 } },
    mcpBreakdown: {},
    bashBreakdown: {},
    categoryBreakdown: {
      coding: { turns: 1, costUSD: opts.costUSD, savingsUSD: 0, retries: 0, editTurns: 1, oneShotTurns: 1 },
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

describe('multi-device & multi-account aggregation', () => {
  it('assigns a wholly missing Antigravity account slice only when the complete residual proves it', () => {
    const stamp = '2026-11-28T12:00:00Z', device = { id: 'dev', name: 'Dev' }
    const ag = makeSession({ sessionId: 'ag', project: 'alpha', projectPath: '/a', provider: 'codex', model: 'ag', costUSD: 4, timestamp: stamp, device, account: { id: 'unknown-ag', provider: 'antigravity', label: 'Unknown' } })
    ag.turns[0]!.assistantCalls[0]!.provider = 'antigravity'
    const other = makeSession({ sessionId: 'other', project: 'alpha', projectPath: '/a', provider: 'codex', model: 'gpt', costUSD: 2, timestamp: stamp, device, account: { id: 'unattributed', provider: 'codex', label: 'Unknown' } })
    const day = aggregateProjectsIntoDays([{ project: 'alpha', projectPath: '/a', sessions: [ag, other] } as ProjectSummary])[0]!
    delete day.byAccount!['unknown-ag']
    const projected = assignAntigravityFallbackDay(day, 'ag-target')
    expect(projected.byAccount?.['ag-target']?.providers?.antigravity?.calls).toBe(1)
    expect(projected.byAccount?.['ag-target']?.cost).toBe(4)
    expect(projected.byAccount?.unattributed).toEqual(day.byAccount?.unattributed)
    expect(projected.cost).toBe(day.cost)
    expect(day.byAccount?.['ag-target']).toBeUndefined()
    expect(assignAntigravityFallbackDay(projected, 'ag-target')).toEqual(projected)
    const mismatch = structuredClone(day); mismatch.inputTokens++
    expect(assignAntigravityFallbackDay(mismatch, 'ag-target')).toBe(mismatch)
    const opaque = structuredClone(day); delete opaque.byAccount!.unattributed!.providers
    expect(assignAntigravityFallbackDay(opaque, 'ag-target')).toBe(opaque)
    const partlyAssigned = structuredClone(day)
    partlyAssigned.byAccount!.known = { calls: 1, cost: 4, providers: { antigravity: structuredClone(day.providers.antigravity!) } }
    expect(assignAntigravityFallbackDay(partlyAssigned, 'ag-target')).toBe(partlyAssigned)
  })
  it('identifies a legacy single-provider Antigravity day only when it explains every metric', () => {
    const device = { id: 'work', name: 'Work' }
    const ag = makeSession({ sessionId: 'old', project: 'p', projectPath: '/p', provider: 'codex', model: 'ag', costUSD: 0,
      timestamp: '2025-11-20T09:00:00Z', device, account: { id: 'unattributed', provider: 'antigravity', label: 'Unassigned' } })
    ag.turns[0]!.assistantCalls[0]!.provider = 'antigravity'
    const day = aggregateProjectsIntoDays([{ project: 'p', projectPath: '/p', sessions: [ag] } as ProjectSummary])[0]!
    delete day.byAccount
    expect(assignAntigravityFallbackDay(day, 'ag').byAccount?.ag?.providers?.antigravity?.calls).toBe(1)
    const partial = { ...day, outputTokens: day.outputTokens + 1 }
    expect(assignAntigravityFallbackDay(partial, 'ag')).toBe(partial)
    expect(day.byAccount).toBeUndefined()
  })

  it('reassigns only unassigned provider day data and retains totals and known accounts', () => {
    const stamp = new Date(2026, 10, 12, 12).toISOString()
    const day = aggregateProjectsIntoDays([{ project: 'alpha', projectPath: '/work/alpha', sessions: [
      makeSession({ sessionId: 'known', project: 'alpha', projectPath: '/work/alpha', provider: 'codex', model: 'gpt', costUSD: 4, timestamp: stamp, device: { id: 'dev', name: 'Dev' }, account: { id: 'known', provider: 'codex', label: 'Known' } }),
      makeSession({ sessionId: 'unknown', project: 'alpha', projectPath: '/work/alpha', provider: 'codex', model: 'gpt', costUSD: 6, timestamp: stamp, device: { id: 'dev', name: 'Dev' }, account: { id: 'unattributed', provider: 'codex', label: 'unattributed' } }),
      makeSession({ sessionId: 'other', project: 'alpha', projectPath: '/work/alpha', provider: 'claude', model: 'claude', costUSD: 3, timestamp: stamp, device: { id: 'dev', name: 'Dev' }, account: { id: 'unattributed', provider: 'claude', label: 'unattributed' } }),
    ] } as ProjectSummary])[0]!
    const rule = { id: 'target', label: 'Target', provider: 'codex', deviceId: 'dev', from: new Date(2026, 10, 12).toISOString(), until: new Date(2026, 10, 13).toISOString() }
    const [result] = applyDailyAccountRules([day], [rule], 'dev', currentTzKey())
    expect(result!.cost).toBe(13)
    expect(result!.byAccount?.known?.cost).toBe(4)
    expect(result!.byAccount?.target?.cost).toBe(6)
    expect(result!.byAccount?.unattributed?.cost).toBe(3)
    expect(result!.byAccount?.unattributed?.providers?.claude?.cost).toBe(3)
    expect(day.byAccount?.unattributed?.cost).toBe(9)
    expect(applyDailyAccountRules([result!], [rule], 'dev', currentTzKey())[0]).toEqual(result)
    expect(applyDailyAccountRules([day], [{ ...rule, until: new Date(2026, 10, 12, 23).toISOString() }], 'dev', currentTzKey())[0]).toEqual(day)
    const legacy = { ...day, byAccount: undefined }
    expect(applyDailyAccountRules([legacy], [rule], 'dev', currentTzKey())[0]).toEqual(legacy)
    const dated = { ...rule, dailyDate: day.date }
    expect(applyDailyAccountRulesByDate([day], [dated], 'dev')[0]).toEqual(result)
    expect(applyDailyAccountRulesByDate([day], [dated], 'other')[0]).toEqual(day)
    expect(applyDailyAccountRulesByDate([day], [{ ...dated, dailyDate: '2026-11-11' }], 'dev')[0]).toEqual(day)
    expect(applyDailyAccountRulesByDate([legacy], [dated], 'dev')[0]).toEqual(legacy)
  })

  it('projects only complete recorded harness slices, retaining named and opaque usage', () => {
    const timestamp = new Date(2026, 10, 12, 12).toISOString(), device = { id: 'work', name: 'Work' }
    const unknown = makeSession({ sessionId: 'open', project: 'p', projectPath: '/p', provider: 'claude', model: 'claude-sonnet', costUSD: 2, timestamp, device, account: { id: 'unattributed', provider: 'opencode', label: 'unattributed' } })
    unknown.turns[0]!.assistantCalls[0]!.provider = 'opencode'
    const known = makeSession({ sessionId: 'known', project: 'p', projectPath: '/p', provider: 'claude', model: 'claude-sonnet', costUSD: 3, timestamp, device, account: { id: 'real-account', provider: 'claude', label: 'Real' } })
    const projects = [{ project: 'p', projectPath: '/p', sessions: [unknown, known] } as ProjectSummary]
    const projected = projectHarnessSessions(projects)
    expect(projected[0]!.sessions[0]!.turns[0]!.assistantCalls[0]!.account?.id).toBe('harness:opencode')
    expect(projected[0]!.sessions[1]!.account?.id).toBe('real-account')
    expect(unknown.turns[0]!.assistantCalls[0]!.account).toBeUndefined()
    const supplementary = structuredClone(unknown)
    supplementary.turns[0]!.assistantCalls[0]!.supplementaryAccounting = true
    expect(projectHarnessSessions([{ ...projects[0]!, sessions: [supplementary] }])[0]!.sessions[0]!.account?.id).toBe('harness:opencode')
    const original = aggregateProjectsIntoDays(projects)[0]!
    const dated = projectHarnessDays([original])[0]!
    expect(dated.byAccount?.['harness:opencode']?.cost).toBe(2)
    expect(dated.byAccount?.['real-account']?.cost).toBe(3)
    expect([dated.calls, dated.cost, dated.inputTokens, dated.outputTokens, dated.cacheReadTokens, dated.cacheWriteTokens]).toEqual([original.calls, original.cost, original.inputTokens, original.outputTokens, original.cacheReadTokens, original.cacheWriteTokens])
    const incomplete = structuredClone(original)
    delete incomplete.byAccount!.unattributed!.providers!.opencode!.cacheReadTokens
    expect(projectHarnessDays([incomplete])[0]).toEqual(incomplete)
    const old = structuredClone(original)
    for (const field of ['inputTokens', 'outputTokens', 'cacheReadTokens', 'cacheWriteTokens'] as const) {
      delete old.byAccount!.unattributed![field]
      delete old.byAccount!.unattributed!.providers!.opencode![field]
    }
    const moved = projectHarnessDays([old])[0]!
    expect(moved.byAccount?.['harness:opencode']?.cost).toBe(2)
    expect(moved.byAccount?.['harness:opencode']?.calls).toBe(1)
    for (const field of ['inputTokens', 'outputTokens', 'cacheReadTokens', 'cacheWriteTokens'] as const) {
      expect(moved.byAccount?.['harness:opencode']?.[field]).toBeUndefined()
      expect(moved.byAccount?.['harness:opencode']?.providers?.opencode?.[field]).toBeUndefined()
    }
    const opaque = structuredClone(original)
    delete opaque.byAccount!.unattributed!.providers
    expect(projectHarnessDays([opaque])[0]).toEqual(opaque)
    expect(harnessAccount('unknown')).toBeUndefined()
  })
  it('retains account provider slices when a second provider is carried into a day', () => {
    const makeDay = (provider: 'claude' | 'codex', id: string, costUSD: number) => {
      const session = makeSession({ sessionId: id, project: 'alpha', projectPath: '/work/alpha', provider, model: id, costUSD, timestamp: '2026-12-01T12:00:00Z', device: { id: 'local', name: 'Local' }, account: { id: 'work', provider, label: 'Work' } })
      return aggregateProjectsIntoDays([{ project: 'alpha', projectPath: '/work/alpha', sessions: [session] } as ProjectSummary])[0]!
    }
    const day = mergeDayEntries([makeDay('claude', 'a', 4)], [makeDay('codex', 'b', 6)], true)[0]!
    expect(day.byAccount?.work?.cost).toBe(10)
    expect(day.byAccount?.work?.providers?.codex?.projects?.['alpha\0/work/alpha']?.path).toBe('/work/alpha')
  })

  let root: string
  let store: MirrorStore

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'codeburn-md-agg-'))
    store = new MirrorStore(join(root, 'mirrors'))
  })

  afterEach(async () => {
    vi.restoreAllMocks()
    await rm(root, { recursive: true, force: true })
  })

  it('breaks equal-cost session ties before truncating the overview and project rankings', async () => {
    const device = { id: 'peer', name: 'Peer' }
    const account = { id: 'a', provider: 'claude', label: 'A' }
    const sessions = ['old', 'z', 'x', 'y', 'new'].map((sessionId, index) => {
      const timestamp = '2026-10-10T' + (index === 0 ? '10' : index === 4 ? '12' : '11') + ':00:00Z'
      return { ...makeSession({ sessionId, timestamp, device, account, provider: 'claude', model: 'claude-sonnet-4-5',
        project: 'demo', projectPath: '/demo', costUSD: 1 }), updatedAt: timestamp }
    })
    await store.upsertDeviceMeta({ ...device, registeredAt: sessions[0]!.updatedAt })
    await store.upsertSessions(device.id, sessions)
    const period = { label: 'day', range: { start: new Date('2026-10-10'), end: new Date('2026-10-10T23:59:59Z') } }
    const report = await buildMenubarPayloadForRange(period, { devices: ['peer'], mirrorStore: store,
      localDevice: { id: 'local', name: 'Local' }, optimize: false, timeline: false })
    expect(report.current.topSessions.map(row => row.sessionId)).toEqual(['new', 'x', 'y'])
    expect(report.current.topProjects[0]?.sessionDetails?.map(row => row.sessionId)).toEqual(['new', 'x', 'y', 'z', 'old'])
  })

  it.each(['desktop default', 'explicit config'])('groups mixed calls and daily-only tools across credentials (%s)', async mode => {
    if (mode === 'desktop default') {
      vi.stubEnv('CODEBURN_DESKTOP_REPORTS', '1')
      onTestFinished(() => { vi.unstubAllEnvs() })
      vi.spyOn(configModule, 'readConfig').mockResolvedValue({})
    } else {
      vi.spyOn(configModule, 'readConfig').mockResolvedValue({
        billingLinks: { groupBy: 'model', deviceIds: ['peer'], rules: [] },
      })
    }
    const timestamp = '2026-10-10T12:00:00.000Z', device = { id: 'peer', name: 'Peer' }
    const period = { label: 'test', range: { start: new Date('2026-10-10'), end: new Date('2026-10-10T23:59:59Z') } }
    const opts = { devices: ['peer'], mirrorStore: store, localDevice: { id: 'local', name: 'Local' }, optimize: false, timeline: false }
    const sessions = (['codex', 'pi', 'zcode', 'opencode'] as const).map((provider, i) => {
      const session = makeSession({ sessionId: 'f-' + i, provider, model: ['gpt-5.4', 'openai/gpt-6.2-sol', 'GLM-5.3-Flash', 'minimax-m3.1-flash-free'][i]!,
        device, timestamp, account: { id: 'account-' + i, provider, label: 'original' }, project: 'test', projectPath: '/test', costUSD: [1, 3, 4, 0][i]! })
      if (!i) {
        const calls = session.turns[0]!.assistantCalls
        calls.push({ ...calls[0]!, model: 'MiniMax-M3', costUSD: 2, deduplicationKey: 'mixed' })
        session.apiCalls++
        session.totalCostUSD += 2
      }
      return { ...session, updatedAt: timestamp }
    })
    await store.upsertDeviceMeta({ ...device, registeredAt: timestamp })
    await store.upsertSessions(device.id, sessions.filter(s => s.sessionId !== 'f-1'))
    await store.upsertDailyEntries(device.id, aggregateProjectsIntoDays([{ project: 'test', projectPath: '/test', sessions } as ProjectSummary]))
    const report = await buildMenubarPayloadForRange(period, opts)
    expect(report.current.accountUsage).toEqual(expect.arrayContaining([
      expect.objectContaining({ label: 'GPT', calls: 2, costUSD: 4, dailyOnlyCalls: 1 }),
      expect.objectContaining({ label: 'GLM', calls: 1, costUSD: 4 }),
      expect.objectContaining({ label: 'MiniMax', calls: 2, costUSD: 2 }),
    ]))
    const subset = await buildMenubarPayloadForRange(period, { ...opts, accounts: ['family:gpt'] })
    expect([subset.current.calls, subset.current.cost]).toEqual([2, 4])
    expect(subset.current.accountUsage?.[0]?.tokens).toBe(3400)
    expect((await store.readDailyEntries('peer'))[0]?.byAccount?.['account-0']?.calls).toBe(2)
  })

  it('links calls across tools and devices without moving a mixed session wholesale or changing the mirror', async () => {
    const mini = { id: 'mini-1', provider: 'minimax', label: 'MiniMax' }
    const codex = { id: 'codex-111111111111', provider: 'codex', label: 'Codex' }
    vi.spyOn(configModule, 'readConfig').mockResolvedValue({
      billingLinks: { deviceIds: ['peer', 'work'], rules: [
        { account: mini, tools: ['codex', 'claude'], modelPrefixes: ['minimax-'] },
      ] },
    })
    const timestamp = '2026-10-10T12:00:00.000Z'
    const range = { start: new Date('2026-10-10'), end: new Date('2026-10-10T23:59:59Z') }
    const opts = { devices: ['all'], mirrorStore: store, localDevice: { id: 'local', name: 'Local' } }
    for (const [id, provider] of [['peer', 'codex'], ['work', 'claude'], ['elsewhere', 'claude']] as const) {
      const device = { id, name: id }
      const session = makeSession({ sessionId: 'source-' + id, provider, model: 'MiniMax-M3', device, timestamp,
        account: provider === 'codex' ? codex : { id: 'unattributed', provider, label: 'unknown' }, project: 'test', projectPath: '/test', costUSD: 3 })
      if (provider === 'codex') {
        const calls = session.turns[0]!.assistantCalls
        calls.push({ ...calls[0]!, model: 'gpt-5.6-sol', costUSD: 2, deduplicationKey: 'separate' })
        session.apiCalls++
        session.totalCostUSD += 2
      }
      await store.upsertDeviceMeta({ ...device, registeredAt: timestamp })
      await store.upsertSessions(id, [{ ...session, updatedAt: timestamp }])
    }
    const before = await store.readSessions(['peer', 'work', 'elsewhere'])
    const select = async (id: string) => (await parser.parseAllSessions(range, 'all', { ...opts, accounts: [id] }))
      .flatMap(project => project.sessions).flatMap(session => session.turns.flatMap(turn => turn.assistantCalls))
    const items = await select(mini.id)
    expect(items.map(c => c.provider).sort()).toEqual(['claude', 'codex'])
    expect(items.map(c => c.costUSD)).toEqual([3, 3])
    expect((await select(codex.id)).map(c => c.costUSD)).toEqual([2])
    expect(await store.readSessions(['peer', 'work', 'elsewhere'])).toEqual(before)
  })

  it('uses the same billing evidence for yesterday on a short view as on a direct query before the daily upload', async () => {
    const device = { id: 'peer', name: 'Peer' }
    const mini = { id: 'mini-1', provider: 'minimax', label: 'MiniMax' }
    vi.spyOn(configModule, 'readConfig').mockResolvedValue({ billingLinks: { deviceIds: ['peer'],
      rules: [{ account: mini, tools: ['codex'], modelPrefixes: ['minimax-'] }] } })
    const now = new Date()
    const start = new Date(now.getFullYear(), now.getMonth(), now.getDate())
    const yesterday = new Date(+start - 3600_000)
    const timestamp = yesterday.toISOString()
    const session = makeSession({ device, sessionId: 'historical', project: 'p', projectPath: '/p', provider: 'codex',
      model: 'MiniMax-M3', costUSD: 2, timestamp, account: { id: 'other', provider: 'codex', label: 'Previous' } })
    await store.upsertDeviceMeta({ ...device, registeredAt: timestamp })
    await store.upsertSessions('peer', [{ ...session, updatedAt: timestamp }])
    const opts = { devices: ['peer'], mirrorStore: store, localDevice: { id: 'local', name: 'Local' }, optimize: false, timeline: false }
    for (const accounts of [undefined, [mini.id]]) {
      const payload = await buildMenubarPayloadForRange({ label: 'day', range: { start, end: now } }, { ...opts, accounts })
      expect(payload.current.calls).toBe(0)
      expect(payload.history.daily.some(d => d.calls === 1 && d.cost === 2)).toBe(true)
    }
    expect(await store.readDailyEntries('peer')).toEqual([])
  })

  it('recovers a daily-only tool slice when every model belongs to one account, keeping mixed or incomplete history unassigned', async () => {
    const device = { id: 'peer', name: 'Peer' }, timestamp = '2026-10-10T12:00:00Z'
    const account = { id: 'unattributed', provider: 'codex', label: 'Unassigned' }
    const mini = { id: 'mini-1', provider: 'minimax', label: 'MiniMax' }
    vi.spyOn(configModule, 'readConfig').mockResolvedValue({ harnessAccountFallback: true,
      billingLinks: { deviceIds: ['peer'], rules: [{ account: mini, tools: ['codex'], modelPrefixes: ['minimax-', 'minimax m'] }] } })
    const make = (model: string) => makeSession({ sessionId: model, project: 'p', projectPath: '/p', provider: 'codex', model, costUSD: 2, timestamp, device, account })
    const days = (models: string[]) => aggregateProjectsIntoDays([{ project: 'p', projectPath: '/p', sessions: models.map(make) } as ProjectSummary])
    await store.upsertDeviceMeta({ ...device, registeredAt: timestamp })
    const period = { label: 'day', range: { start: new Date('2026-10-10'), end: new Date('2026-10-10T23:59:59Z') } }
    const opts = { devices: ['peer'], mirrorStore: store, localDevice: { id: 'local', name: 'Local' }, accounts: [mini.id] }
    await store.upsertDailyEntries(device.id, days(['MiniMax-M3', 'MiniMax-M2.7']))
    const assigned = await buildDurablePeriod(period, opts)
    expect(assigned.data.calls).toBe(2)
    expect(assigned.accountUsage?.[0]).toMatchObject({ calls: 2, dailyOnlyCalls: 2, tools: [{ provider: 'codex', dailyOnlyCalls: 2 }] })
    await store.upsertDailyEntries(device.id, days(['MiniMax-M3', 'gpt-5.5']))
    expect((await buildDurablePeriod(period, opts)).data.calls).toBe(0)
    const incomplete = days(['MiniMax-M3'])
    incomplete[0]!.byAccount!.unattributed!.providers!.codex!.models = {}
    await store.upsertDailyEntries(device.id, incomplete)
    expect((await buildDurablePeriod(period, opts)).data.calls).toBe(0)
  })

  it('limits confirmed historical calls to the requested source days and models, even across midnight', async () => {
    const account = { id: 'codex-111111111111', provider: 'codex', label: 'Codex' }
    const device = { id: 'peer', name: 'Peer' }
    vi.spyOn(configModule, 'readConfig').mockResolvedValue({ harnessAccountFallback: true, billingLinks: {
      deviceIds: ['peer'], rules: [{ account, tools: ['codex'], modelPrefixes: ['gpt-'], days: { from: '2026-06-01', to: '2026-06-09' } }],
    } })
    const start = new Date(2026, 5, 1), end = new Date(2026, 5, 10)
    const times = [+start - 1, +start, +end - 1, +end, +end - 100]
    const sessions = times.map((time, i) => {
      const timestamp = new Date(time).toISOString()
      return { ...makeSession({ device, sessionId: String(i), project: 'p', projectPath: '/p', provider: 'codex',
        model: i === 4 ? 'MiniMax-M3' : 'gpt-5.5', costUSD: 1, timestamp,
        account: { id: 'unattributed', provider: 'codex', label: 'Unknown' } }), updatedAt: timestamp }
    })
    await store.upsertDeviceMeta({ ...device, registeredAt: start.toISOString() })
    await store.upsertSessions('peer', sessions)
    const selected = await parser.parseAllSessions({ start: new Date(+start - 1000), end: new Date(+end + 1000) }, 'codex',
      { devices: ['peer'], mirrorStore: store, localDevice: { id: 'local', name: 'Local' }, accounts: [account.id] })
    expect(selected.flatMap(p => p.sessions.map(s => s.sessionId)).sort()).toEqual(['1', '2'])
  })

  it('reassigns a sealed mixed-tool account slice before filtering and exposes only active choices', async () => {
    const mini = { id: 'mini-1', provider: 'minimax', label: 'MiniMax' }
    const codex = { id: 'codex-111111111111', provider: 'codex', label: 'Codex' }
    const unused = { id: 'other-1', provider: 'other', label: 'Unused' }
    vi.spyOn(configModule, 'readConfig').mockResolvedValue({
      harnessAccountFallback: true,
      billingLinks: { deviceIds: ['peer'], rules: [
        { account: mini, tools: ['codex', 'claude'], modelPrefixes: ['minimax-'] },
        { account: unused, tools: ['dsh'], modelPrefixes: ['else'] },
      ] },
    })
    const timestamp = '2026-10-10T12:00:00.000Z', device = { id: 'peer', name: 'Peer' }
    const period = { label: 'test', range: { start: new Date('2026-10-10'), end: new Date('2026-10-10T23:59:59Z') } }
    const opts = { devices: ['peer'], mirrorStore: store, localDevice: { id: 'local', name: 'Local' }, optimize: false, timeline: false }
    const sessions = (['codex', 'claude', 'codex'] as const).map((provider, i) => {
      const s = makeSession({ sessionId: 'a-' + i, provider, model: i === 2 ? 'gpt-5.6-sol' : 'MiniMax-M3', device, timestamp,
        account: provider === 'codex' ? codex : { id: 'unattributed', provider, label: 'unknown' }, project: 'test', projectPath: '/test', costUSD: [1, 3, 8][i]! })
      return { ...s, updatedAt: timestamp }
    })
    const days = aggregateProjectsIntoDays([{ project: 'test', projectPath: '/test', sessions } as ProjectSummary])
    await store.upsertDeviceMeta({ ...device, registeredAt: timestamp, accounts: [unused] })
    await store.upsertSessions(device.id, sessions)
    await store.upsertDailyEntries(device.id, days)
    const report = await buildMenubarPayloadForRange(period, opts)
    expect(report.current.accountUsage?.find(row => row.id === mini.id)).toMatchObject({
      calls: 2, tokens: 3400, costUSD: 4,
      tools: expect.arrayContaining([{ provider: 'claude', calls: 1, costUSD: 3, tokens: 1700 }, { provider: 'codex', calls: 1, costUSD: 1, tokens: 1700 }]),
    })
    expect(report.availableAccounts?.map(a => a.id).sort()).toEqual([codex.id, mini.id])
    for (const [id, calls, cost] of [[mini.id, 2, 4], [codex.id, 1, 8], [mini.id + ',' + codex.id, 3, 12]] as const) {
      const subset = await buildMenubarPayloadForRange(period, { ...opts, accounts: id.split(',') })
      expect([subset.current.calls, subset.current.cost]).toEqual([calls, cost])
      expect(subset.current.accountUsage?.reduce((v, a) => v + a.costUSD, 0)).toBe(cost)
      expect(subset.history.daily.find(d => d.date === '2026-10-10')?.cost).toBe(cost)
      expect(subset.availableAccounts?.map(a => a.id).sort()).toEqual([codex.id, mini.id])
    }
    const claude = await buildMenubarPayloadForRange(period, { ...opts, provider: 'claude' })
    expect(claude.availableAccounts?.map(a => a.id)).toEqual([mini.id])
    expect(claude.current.accountUsage?.[0]?.tools).toEqual([{ provider: 'claude', calls: 1, costUSD: 3, tokens: 1700 }])
    expect((await store.readDailyEntries('peer'))[0]?.byAccount?.[codex.id]?.calls).toBe(2)
  })

  it('prices missing mirrored usage on read without replacing an invoice, included calls or a legitimate zero', async () => {
    const device = { id: 'peer', name: 'Peer' }, account = { id: 'codex-111111111111', provider: 'codex', label: 'Codex' }
    const when = new Date()
    when.setDate(when.getDate() - 2)
    when.setHours(12, 0, 0, 0)
    const timestamp = when.toISOString()
    const sessions = (['unpriced', 'recorded', 'included', 'recorded'] as const).map((basis, i) => {
      const session = makeSession({ sessionId: 'cost-' + i, device, account, timestamp, project: 'demo', projectPath: '/demo',
        provider: 'codex', model: 'gpt-5.6-sol', costUSD: i === 1 ? 9 : 0 })
      const call = session.turns[0]!.assistantCalls[0]!
      call.costBasis = basis
      call.speed = 'fast'
      return { ...session, updatedAt: timestamp }
    })
    await store.upsertDeviceMeta({ ...device, registeredAt: timestamp })
    await store.upsertSessions(device.id, sessions)
    const range = { start: new Date(when.getFullYear(), when.getMonth(), when.getDate()), end: when }
    const opts = { devices: [device.id], mirrorStore: store, localDevice: { id: 'local', name: 'Local' } }
    const raw = await store.readSessions([device.id], range)
    const projects = await parser.parseAllSessions(range, 'all', opts)
    const rows = projects.flatMap(p => p.sessions).sort((a,b) => a.sessionId.localeCompare(b.sessionId))
    // (1k input at $4/M, 500 output at $20/M and 200 cache hits at $0.4/M) x 2.
    expect(rows[0]!.totalCostUSD).toBeCloseTo(0.02816, 9)
    expect(rows[0]!.turns[0]!.assistantCalls[0]!.costBasis).toBe('calculated')
    const report = await buildMenubarPayloadForRange({ label: 'day', range }, { ...opts, optimize: false, timeline: false })
    expect(report.current.speedBreakdown?.fast).toMatchObject({ calls: 4, tokens: 6800, premiumUSD: null })
    expect(report.current.speedBreakdown?.fast?.costUSD).toBeCloseTo(9.02816, 9)
    expect(report.history.daily.find(d => d.date === timestamp.slice(0, 10))?.cost).toBeCloseTo(9.02816, 9)
    expect(rows.slice(1).map(r => r.totalCostUSD)).toEqual([9, 0, 0])
    expect(projects.reduce((n, p) => n + p.totalCostUSD, 0)).toBeCloseTo(9.02816, 9)
    expect(await store.readSessions([device.id], range)).toEqual(raw)
  })

  it('counts only explicitly unpriced requests in a mixed-cost model and preserves included and recorded zeros', () => {
    const sessions = (['unpriced', 'included', 'recorded', 'recorded'] as const).map((basis, i) => {
      const row = makeSession({
        sessionId: 'mixed-' + i, device: { id: 'peer', name: 'Peer' }, account: { id: 'a', provider: 'codex', label: 'A' },
        timestamp: '2026-10-10T12:00:00Z', project: 'p', projectPath: '/p',
        provider: 'codex', model: i === 1 ? 'subscription-name' : i === 2 ? 'zero-invoice-name' : 'new-model-name', costUSD: i === 3 ? 4 : 0,
      })
      row.turns[0]!.assistantCalls[0]!.costBasis = basis
      return row
    })
    const report = buildPeriodData('mixed', [{ project: 'p', projectPath: '/p', sessions } as ProjectSummary])
    expect(report.unpricedModels).toEqual([{ model: 'new-model-name', calls: 1, tokens: 1700 }])
  })

  it('repairs only evidenced missing charges in sealed history, including mixed-price models and account filters', async () => {
    const device = { id: 'peer', name: 'Peer' }, account = { id: 'codex-111111111111', provider: 'codex', label: 'Codex' }
    const timestamp = '2026-10-10T12:00:00Z'
    const sessions = [0, 7].map((costUSD, index) => {
      const row = makeSession({ sessionId: 'sealed-' + index, device, account, timestamp, project: 'alpha', projectPath: '/alpha',
        provider: 'codex', model: 'gpt-5.6-sol', costUSD })
      row.turns[0]!.assistantCalls[0]!.costBasis = index ? 'recorded' : 'unpriced'
      return { ...row, updatedAt: timestamp }
    })
    const beta = makeSession({ sessionId: 'other', device, account, timestamp, project: 'beta', projectPath: '/beta',
      provider: 'codex', model: 'gpt-5.6-sol', costUSD: 3 })
    beta.turns[0]!.assistantCalls[0]!.costBasis = 'recorded'
    await store.upsertDeviceMeta({ ...device, registeredAt: timestamp })
    await store.upsertSessions(device.id, [...sessions, { ...beta, updatedAt: timestamp }])
    const days = aggregateProjectsIntoDays([
      { project: 'alpha', projectPath: '/alpha', sessions } as ProjectSummary,
      { project: 'beta', projectPath: '/beta', sessions: [beta] } as ProjectSummary,
    ])
    await store.upsertDailyEntries(device.id, days)
    const period = { label: 'day', range: { start: new Date('2026-10-10'), end: new Date('2026-10-10T23:59:59Z') } }
    const opts = { devices: [device.id], mirrorStore: store, localDevice: { id: 'local', name: 'Local' } }
    for (const [filter, amount, calls] of [
      [{}, 10.01408, 3], [{ accounts: [account.id] }, 10.01408, 3], [{ provider: 'codex' }, 10.01408, 3],
      [{ project: ['alpha'] }, 7.01408, 2], [{ project: ['beta'] }, 3, 1], [{ exclude: ['beta'] }, 7.01408, 2],
    ] as [Parameters<typeof buildDurablePeriod>[1], number, number][]) {
      const result = await buildDurablePeriod(period, { ...opts, ...filter })
      expect(result.data.cost).toBeCloseTo(amount, 9)
      expect(result.data.calls).toBe(calls)
      expect(result.days[0]!.cost).toBeCloseTo(amount, 9)
    }
    expect((await store.readDailyEntries(device.id))[0]!.cost).toBe(10)
  })

  it('recovers exactly matched Antigravity model charges when a different model survives only in daily history', async () => {
    const device = { id: 'peer', name: 'Peer' }
    const account = { id: 'ag', provider: 'antigravity', label: 'AG' }
    const timestamp = '2026-11-29T12:00:00Z'
    const sessions = ['gemini-pro-orchestrator-neon', 'gemini-4-hydrogen'].map((model, i) => {
      const row = makeSession({ sessionId: 'ag-' + i, device, account, timestamp, project: 'alpha', projectPath: '/alpha',
        provider: 'antigravity', model, costUSD: i ? 2 : 0 })
      row.turns[0]!.assistantCalls[0]!.costBasis = i ? 'recorded' : 'unpriced'
      return { ...row, updatedAt: timestamp }
    })
    await store.upsertDeviceMeta({ ...device, registeredAt: timestamp })
    await store.upsertSessions(device.id, [sessions[0]!])
    const days = aggregateProjectsIntoDays([{ project: 'alpha', projectPath: '/alpha', sessions } as ProjectSummary])
    await store.upsertDailyEntries(device.id, days)
    const period = { label: 'day', range: { start: new Date('2026-11-29'), end: new Date('2026-11-29T23:59:59Z') } }
    const opts = { devices: [device.id], mirrorStore: store, localDevice: { id: 'local', name: 'Local' } }
    const result = await buildDurablePeriod(period, opts)
    expect(result.data.calls).toBe(2)
    expect(result.data.cost).toBeCloseTo(2.01053, 9)
    expect(result.days[0]!.models['gemini-4-hydrogen']?.cost).toBe(2)
    expect((await store.readDailyEntries(device.id))[0]!.cost).toBe(2)
  })

  it('only moves Codex writes back to input for a recovered rate with the same metered prompt', async () => {
    const device = { id: 'peer', name: 'Peer' }, account = { id: 'codex-111111111111', provider: 'codex', label: 'Codex' }
    const timestamp = '2026-10-10T12:00:00Z'
    const row = makeSession({ sessionId: 'writes', device, account, timestamp, project: 'alpha', projectPath: '/alpha',
      provider: 'codex', model: 'gpt-5.5', costUSD: 0 })
    const call = row.turns[0]!.assistantCalls[0]!
    call.costBasis = 'unpriced'
    call.usage.inputTokens = row.totalInputTokens = 800
    call.usage.cacheCreationInputTokens = row.totalCacheWriteTokens = 200
    await store.upsertDeviceMeta({ ...device, registeredAt: timestamp })
    await store.upsertSessions(device.id, [{ ...row, updatedAt: timestamp }])
    const days = aggregateProjectsIntoDays([{ project: 'alpha', projectPath: '/alpha', sessions: [row] } as ProjectSummary])
    await store.upsertDailyEntries(device.id, days)
    const period = { label: 'day', range: { start: new Date('2026-10-10'), end: new Date('2026-10-10T23:59:59Z') } }
    const opts = { devices: [device.id], mirrorStore: store, localDevice: { id: 'local', name: 'Local' } }
    const result = await buildDurablePeriod(period, opts)
    const priced = result.liveProjects[0]!.sessions[0]!
    expect(priced.totalCostUSD).toBeGreaterThan(0)
    expect(result.data.cost).toBeCloseTo(priced.totalCostUSD, 9)
    expect([result.data.inputTokens, result.data.cacheWriteTokens]).toEqual([1000, 0])
    // A different prompt length cannot explain this sealed day.
    call.usage.inputTokens = row.totalInputTokens = 801
    await store.upsertDailyEntries(device.id, aggregateProjectsIntoDays([{ project: 'alpha', projectPath: '/alpha', sessions: [row] } as ProjectSummary]))
    const mismatch = await buildDurablePeriod(period, opts)
    expect(mismatch.data.cost).toBe(0)
    expect(mismatch.data.inputTokens).toBe(801)
  })

  it('reconciles only completely explained cross-device duplicates, without changing other providers', () => {
    const stamp = '2026-07-15T12:00:00.000Z'
    const account = { id: 'known', provider: 'claude', label: 'Known' }
    const one = makeSession({ sessionId: 'same', project: 'p', projectPath: '/p', provider: 'claude', model: 'claude', costUSD: 2, timestamp: stamp, device: { id: 'one', name: 'One' }, account })
    const duplicate = { ...one, device: { id: 'two', name: 'Two' } }
    const other = makeSession({ sessionId: 'other', project: 'p', projectPath: '/p', provider: 'codex', model: 'gpt-5', costUSD: 3, timestamp: stamp, device: { id: 'two', name: 'Two' }, account: { id: 'codex', provider: 'codex', label: 'Codex' } })
    const projects = (sessions: SessionSummary[]): ProjectSummary[] => [{ project: 'p', projectPath: '/p', sessions, totalCostUSD: 0, totalSavingsUSD: 0, totalApiCalls: 0, totalProxiedCostUSD: 0 }]
    const [baseline] = aggregateProjectsIntoDays(projects([one, duplicate, other]))
    const [live] = aggregateProjectsIntoDays(projects([one, other]))
    const [repeated] = aggregateProjectsIntoDays(projects([duplicate]))
    const [result] = reconcileDuplicateDaySlices([baseline!], [live!], [repeated!])
    expect(result!.calls).toBe(2)
    expect(result!.cost).toBe(5)
    expect(result!.inputTokens).toBe(2000)
    expect(result!.cacheReadTokens).toBe(400)
    expect(result!.providers.claude?.calls).toBe(1)
    expect(result!.providers.codex).toEqual(baseline!.providers.codex)
    expect(result!.byAccount?.known?.calls).toBe(1)
    expect(baseline!.calls).toBe(3)
    const withOpaque = structuredClone(baseline!)
    withOpaque.byAccount!.opaque = { calls: 0, cost: 1e-15, savingsUSD: 0 }
    const [preserved] = reconcileDuplicateDaySlices([withOpaque], [live!], [repeated!])
    expect(preserved!.calls).toBe(2)
    expect(preserved!.byAccount?.opaque).toEqual(withOpaque.byAccount.opaque)
    const incomplete = structuredClone(baseline!)
    delete incomplete.providers.claude!.cacheReadTokens
    expect(reconcileDuplicateDaySlices([incomplete], [live!], [repeated!])[0]).toBe(incomplete)
    const unmatched = structuredClone(repeated!)
    unmatched.providers.claude!.calls += 1
    expect(reconcileDuplicateDaySlices([baseline!], [live!], [unmatched])[0]).toBe(baseline)
  })

  it('reconciles fully evidenced duplicate days even when unrelated hydration is incomplete', async () => {
    vi.spyOn(configModule, 'readConfig').mockResolvedValue({})
    vi.spyOn(parser, 'isSessionHydrationComplete').mockReturnValue(false)
    const date = new Date(); date.setDate(date.getDate() - 2); date.setHours(12, 0, 0, 0)
    const stamp = date.toISOString(), account = { id: 'known', provider: 'claude', label: 'Known' }
    const one = makeSession({ sessionId: 'same', project: 'p', projectPath: '/p', provider: 'claude', model: 'claude', costUSD: 2, timestamp: stamp, device: { id: 'one', name: 'One' }, account })
    const two = { ...one, device: { id: 'two', name: 'Two' } }
    for (const session of [one, two]) {
      await store.upsertDeviceMeta({ ...session.device!, registeredAt: stamp })
      await store.upsertSessions(session.device!.id, [{ ...session, updatedAt: stamp }])
      await store.upsertDailyEntries(session.device!.id, aggregateProjectsIntoDays([{ project: 'p', projectPath: '/p', sessions: [session] } as ProjectSummary]))
    }
    const before = await store.readDailyEntries('two')
    const range = { label: 'day', range: { start: new Date(date.getFullYear(), date.getMonth(), date.getDate()), end: new Date(date.getFullYear(), date.getMonth(), date.getDate(), 23, 59, 59, 999) } }
    const result = await buildDurablePeriod(range, { devices: ['one', 'two'], provider: 'all', mirrorStore: store, localDevice: { id: 'local', name: 'Local' } })
    expect(result.data.calls).toBe(1)
    expect(result.data.inputTokens).toBe(1000)
    expect(result.data.cacheReadTokens).toBe(200)
    expect(result.data.cost).toBe(2)
    expect(await store.readDailyEntries('two')).toEqual(before)
  })

  it('separates Claude Code and Desktop under one account without assuming the client for a mirror', async () => {
    const account = { id: 'one-claude', provider: 'claude', label: 'Claude' }
    const device = { id: 'work', name: 'Work' }
    const day = new Date(2026, 9, 10, 12)
    const timestamp = day.toISOString()
    const sessions = (['claude-config', 'claude-desktop', 'claude-desktop-ledger', undefined] as const).map((kind, i) => {
      const s = makeSession({ sessionId: String(i), project: 'p', projectPath: '/p', device, provider: 'claude', timestamp, account,
        model: 'claude-opus-5', costUSD: 1 + i })
      if (kind) s.source = { kind, id: kind, label: 'client', path: '/not-for-export' }
      return s
    })
    vi.spyOn(configModule, 'readConfig').mockResolvedValue({ billingLinks: { deviceIds: [device.id],
      rules: [{ account, tools: ['claude'], modelPrefixes: ['claude-'] }] } })
    vi.spyOn(parser, 'parseAllSessions').mockImplementation(async range => range && range.start <= day && range.end >= day ?
      [{ project: 'p', projectPath: '/p', sessions, totalApiCalls: 4, totalCostUSD: 10, totalSavingsUSD: 0, totalProxiedCostUSD: 0 }] : [])
    vi.spyOn(dailyCache, 'ensureCacheHydrated').mockResolvedValue(dailyCache.emptyCache())
    const period = { label: 'day', range: { start: new Date(2026, 9, 10), end: new Date(2026, 9, 10, 23, 59, 59) } }
    const actual = await buildDurablePeriod(period, { devices: ['local'], localDevice: device })
    const group = actual.accountUsage?.find(a => a.id === account.id)
    expect(group?.tools[0]?.clients).toEqual(expect.arrayContaining([
      { source: 'code', calls: 1, tokens: 1700, costUSD: 1 },
      { source: 'desktop', calls: 2, tokens: 3400, costUSD: 5 },
      { source: 'unknown', calls: 1, tokens: 1700, costUSD: 4 },
    ]))
    expect(JSON.stringify(group)).not.toContain('not-for-export')
  })

  it('deduplicates under the source identity before billing links, including unrelated opaque account rows', async () => {
    const deviceIds = ['one', 'two']
    const account = { id: 'unattributed', provider: 'claude', label: 'Unknown' }
    const target = { id: 'claude-sub', provider: 'claude', label: 'Claude' }
    vi.spyOn(configModule, 'readConfig').mockResolvedValue({ harnessAccountFallback: true,
      billingLinks: { deviceIds, rules: [{ account: target, tools: ['claude'], modelPrefixes: ['claude-'] }] } })
    const stamp = '2026-10-10T08:00:00Z'
    for (const id of deviceIds) {
      const device = { id, name: id }
      const session = makeSession({ sessionId: 'same', project: 'p', projectPath: '/p', provider: 'claude', model: 'claude-sonnet-5', costUSD: 2, timestamp: stamp, device, account })
      session.turns[0]!.assistantCalls[0]!.deduplicationKey = 'same-message'
      const days = aggregateProjectsIntoDays([{ project: 'p', projectPath: '/p', sessions: [session] } as ProjectSummary])
      days[0]!.byAccount!.legacy = { calls: 0, cost: 0, savingsUSD: 0, sessions: 1 }
      await store.upsertDeviceMeta({ ...device, registeredAt: stamp })
      await store.upsertSessions(id, [{ ...session, updatedAt: stamp }])
      await store.upsertDailyEntries(id, days)
    }
    const period = { label: 'day', range: { start: new Date('2026-10-10'), end: new Date('2026-10-10T23:59:59Z') } }
    const opts = { devices: deviceIds, mirrorStore: store, localDevice: { id: 'local', name: 'Local' } }
    const report = await buildDurablePeriod(period, opts)
    expect([report.data.calls, report.data.cost]).toEqual([1, 2])
    expect(report.accountUsage).toMatchObject([{ id: target.id, calls: 1, costUSD: 2 }])
    const unassigned = await buildDurablePeriod(period, { ...opts, accounts: ['unattributed'] })
    expect(unassigned.data.calls).toBe(0)
  })

  it('includes a configured Antigravity account for a known device even without current usage', async () => {
    const id = 'antigravity-manual-123456abcdef'
    vi.spyOn(configModule, 'readConfig').mockResolvedValue({ antigravityFallbackAccount: { id, deviceIds: ['local'] }, accountAliases: { [id]: 'Antigravity work' } })
    const cache = dailyCache.emptyCache()
    vi.spyOn(dailyCache, 'loadDailyCache').mockResolvedValue(cache)
    vi.spyOn(dailyCache, 'ensureCacheHydrated').mockResolvedValue(cache)
    vi.spyOn(parser, 'parseAllSessions').mockResolvedValue([])
    const now = new Date()
    const payload = await buildMenubarPayloadForRange({ label: 'day', range: { start: new Date(now.getFullYear(), now.getMonth(), now.getDate()), end: now } }, { devices: ['local'], mirrorStore: store, localDevice: { id: 'local', name: 'Local' }, optimize: false, timeline: false })
    expect(payload.availableAccounts).toContainEqual({ id, provider: 'antigravity', label: 'Antigravity work' })
  })

  it('includes configured rule and known-device default accounts without inventing unknown devices', async () => {
    vi.spyOn(configModule, 'readConfig').mockResolvedValue({ accountRules: [{ id: 'rule', provider: 'opencode', label: 'Rule' }], deviceDefaultAccounts: { local: { hermes: 'default' }, unknown: { codex: 'hidden' } }, accountAliases: { default: 'Default' } })
    const cache = dailyCache.emptyCache()
    vi.spyOn(dailyCache, 'loadDailyCache').mockResolvedValue(cache)
    vi.spyOn(dailyCache, 'ensureCacheHydrated').mockResolvedValue(cache)
    vi.spyOn(parser, 'parseAllSessions').mockResolvedValue([])
    const now = new Date()
    const payload = await buildMenubarPayloadForRange({ label: 'day', range: { start: new Date(now.getFullYear(), now.getMonth(), now.getDate()), end: now } }, { devices: ['local'], mirrorStore: store, localDevice: { id: 'local', name: 'Local' }, optimize: false, timeline: false })
    expect(payload.availableAccounts).toEqual(expect.arrayContaining([{ id: 'rule', provider: 'opencode', label: 'Rule' }, { id: 'default', provider: 'hermes', label: 'Default' }]))
    expect(payload.availableAccounts?.some(account => account.id === 'hidden')).toBe(false)
  })

  it('projects harness accounts before direct device and account selection', async () => {
    vi.spyOn(configModule, 'readConfig').mockResolvedValue({ harnessAccountFallback: true })
    const stamp = new Date().toISOString()
    for (const id of ['home', 'work']) {
      const device = { id, name: id }
      const unknown = makeSession({ sessionId: `${id}-unknown`, project: 'p', projectPath: '/p', provider: 'claude', model: 'claude', costUSD: 2, timestamp: stamp, device, account: { id: 'unattributed', provider: 'claude', label: 'unattributed' } })
      const known = makeSession({ sessionId: `${id}-known`, project: 'p', projectPath: '/p', provider: 'claude', model: 'claude', costUSD: 3, timestamp: stamp, device, account: { id: 'known', provider: 'claude', label: 'Known' } })
      await store.upsertSessions(id, [{ ...unknown, updatedAt: stamp }, { ...known, updatedAt: stamp }])
    }
    const options = { devices: ['home'], mirrorStore: store, localDevice: { id: 'local', name: 'Local' } }
    const ids = async (accounts?: string[]) => (await parser.parseAllSessions(undefined, 'all', { ...options, accounts })).flatMap(p => p.sessions).map(s => s.account?.id).sort()
    expect(await ids(['harness:claude'])).toEqual(['harness:claude'])
    expect(await ids(['unattributed'])).toEqual([])
    expect(await ids(['all'])).toEqual(['harness:claude', 'known'])
    expect(await ids(['known', 'harness:claude'])).toEqual(['harness:claude', 'known'])
    expect(await ids()).toEqual(['known', 'unattributed'])
  })

  it('does not apply unrelated local hydration status to a remote-only report', async () => {
    const now = new Date(), remote = { id: 'dev-remote', name: 'Studio' }
    const s = makeSession({ sessionId: 'remote-today', project: 'alpha', projectPath: '/work/alpha', provider: 'codex', model: 'gpt-5', costUSD: 2, timestamp: now.toISOString(), device: remote, account: { id: 'acc-work', provider: 'codex', label: 'Work' } })
    await store.upsertDeviceMeta({ id: remote.id, name: remote.name, registeredAt: now.toISOString() })
    await store.upsertSessions(remote.id, [{ ...s, updatedAt: now.toISOString() }])
    const incomplete = { ...parser.sessionHydrationSnapshot(), complete: false, deferredForFirstPaint: false }
    const hydration = vi.spyOn(parser, 'sessionHydrationSnapshot').mockReturnValue(incomplete)
    const cacheHydration = vi.spyOn(dailyCache, 'ensureCacheHydrated')
    const range = { label: 'Today', range: { start: new Date(now.getFullYear(), now.getMonth(), now.getDate()), end: now } }
    const payload = await buildMenubarPayloadForRange(range, { devices: [remote.id], localDevice: { id: 'local-device', name: 'Laptop' }, mirrorStore: store, optimize: false, timeline: false })
    expect(payload.current.calls).toBe(1)
    expect(payload.stale).toBeUndefined()
    expect(cacheHydration).not.toHaveBeenCalled()
    expect(hydration).not.toHaveBeenCalled()
    vi.spyOn(parser, 'resolveParserLocalDevice').mockResolvedValue({ id: 'local-device', name: 'Laptop' })
    const byName = await buildMenubarPayloadForRange(range, { devices: ['Studio'], mirrorStore: store, optimize: false, timeline: false })
    expect(byName.current.calls).toBe(1)
    expect(byName.stale).toBeUndefined()
    expect(cacheHydration).not.toHaveBeenCalled()
    const mixed = await buildMenubarPayloadForRange(range, { devices: ['all'], localDevice: { id: 'local-device', name: 'Laptop' }, mirrorStore: store, optimize: false, timeline: false })
    expect(mixed.stale).toBe(true)
    expect(hydration).toHaveBeenCalled()
  })

  it('projects only fully reconciled source-scoped Claude days and leaves other devices untouched', async () => {
    const now = new Date(), date = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1, 12), ts = date.toISOString()
    const start = new Date(date.getFullYear(), date.getMonth(), date.getDate()), end = new Date(date.getFullYear(), date.getMonth(), date.getDate() + 1)
    const local = { id: 'local', name: 'Work' }, remote = { id: 'remote', name: 'Home' }, unknown = { id: 'unattributed', provider: 'claude', label: 'unattributed' }
    const desktop = makeSession({ sessionId: 'desktop', project: 'alpha', projectPath: '/alpha', provider: 'claude', model: 'claude', costUSD: 2, timestamp: ts, device: local, account: unknown })
    desktop.source = { id: 'desktop', label: 'Desktop', path: '/desktop', kind: 'claude-desktop' }
    const cli = makeSession({ sessionId: 'cli', project: 'alpha', projectPath: '/alpha', provider: 'claude', model: 'claude', costUSD: 3, timestamp: ts, device: local, account: unknown })
    cli.source = { id: 'cli', label: 'CLI', path: '/cli', kind: 'claude-config' }
    const remoteSession = makeSession({ sessionId: 'remote', project: 'alpha', projectPath: '/alpha', provider: 'claude', model: 'claude', costUSD: 4, timestamp: ts, device: remote, account: unknown })
    const project = (sessions: SessionSummary[]) => ({ project: 'alpha', projectPath: '/alpha', sessions, totalCostUSD: 0, totalSavingsUSD: 0, totalApiCalls: 0, totalProxiedCostUSD: 0 })
    const baseline = aggregateProjectsIntoDays([project([desktop, cli])])[0]!
    const remoteDay = aggregateProjectsIntoDays([project([remoteSession])])[0]!
    const cache = { ...dailyCache.emptyCache(), tzKey: currentTzKey(), days: [baseline] }
    const rule = { id: 'claude-desktop-account', label: 'Desktop', provider: 'claude', deviceId: local.id, configDir: '/desktop', from: start.toISOString(), until: end.toISOString(), dailyDate: baseline.date }
    let config: import('../src/config.js').CodeburnConfig = { accountBackfillRules: [rule] }
    let incomplete = false
    vi.spyOn(configModule, 'readConfig').mockImplementation(async () => config)
    vi.spyOn(dailyCache, 'loadDailyCache').mockResolvedValue(cache)
    vi.spyOn(dailyCache, 'ensureCacheHydrated').mockResolvedValue(cache)
    vi.spyOn(parser, 'isSessionHydrationComplete').mockReturnValue(true)
    vi.spyOn(parser, 'parseAllSessions').mockImplementation(async (_range, _provider, options) => {
      const requested = options?.devices ?? ['local']
      const localRows = requested.includes('local') || requested.includes('all') ? (incomplete && !options?.accounts ? [desktop] : [desktop, cli]) : []
      const remoteRows = requested.includes('all') || requested.includes(remote.id) ? [remoteSession] : []
      const attributed = await applyAccounts([project([...localRows, ...remoteRows])], { deviceId: local.id, config, observe: false })
      const projected = options?.projectHarnessAccounts ? projectHarnessSessions(attributed) : attributed
      return options?.accounts ? parser.filterProjectsByAccount(projected, options.accounts) : projected
    })
    await store.upsertDeviceMeta({ ...remote, registeredAt: ts })
    await store.upsertDailyEntries(remote.id, [remoteDay])
    const range = { label: 'day', range: { start, end: new Date(end.getTime() - 1) } }
    const opts = { devices: ['all'], provider: 'claude', mirrorStore: store, localDevice: local, optimize: false, timeline: false }
    const all = await buildMenubarPayloadForRange(range, opts)
    const named = await buildMenubarPayloadForRange(range, { ...opts, accounts: [rule.id] })
    const unassigned = await buildMenubarPayloadForRange(range, { ...opts, accounts: ['unattributed'] })
    expect([all.current.calls, named.current.calls, unassigned.current.calls]).toEqual([3, 1, 2])
    expect([all.current.cost, named.current.cost, unassigned.current.cost]).toEqual([9, 2, 7])
    expect(named.current.inputTokens + unassigned.current.inputTokens).toBe(all.current.inputTokens)
    expect(named.current.outputTokens + unassigned.current.outputTokens).toBe(all.current.outputTokens)
    expect(named.current.cacheReadTokens + unassigned.current.cacheReadTokens).toBe(all.current.cacheReadTokens)
    const allProvidersNamed = await buildMenubarPayloadForRange(range, { ...opts, provider: 'all', accounts: [rule.id] })
    const allProvidersUnknown = await buildMenubarPayloadForRange(range, { ...opts, provider: 'all', accounts: ['unattributed'] })
    expect([allProvidersNamed.current.cost, allProvidersUnknown.current.cost]).toEqual([2, 7])
    expect((await buildMenubarPayloadForRange(range, { ...opts, devices: [remote.id], accounts: [rule.id] })).current.cost).toBe(0)
    expect(cache.days[0]).toEqual(baseline)
    incomplete = true
    expect((await buildMenubarPayloadForRange(range, { ...opts, accounts: [rule.id] })).current.cost).toBe(0)
    expect((await buildMenubarPayloadForRange(range, { ...opts, accounts: ['unattributed'] })).current.cost).toBe(9)
    expect((await buildMenubarPayloadForRange(range, { ...opts, provider: 'all', accounts: [rule.id] })).current.cost).toBe(0)
    expect((await buildMenubarPayloadForRange(range, { ...opts, provider: 'all', accounts: ['unattributed'] })).current.cost).toBe(9)
    incomplete = false
    const knownCli = { ...cli, account: { id: 'verified-cli', provider: 'claude', label: 'Known' } }
    cache.days = [aggregateProjectsIntoDays([project([desktop, knownCli])])[0]!]
    expect((await buildMenubarPayloadForRange(range, { ...opts, accounts: [rule.id] })).current.cost).toBe(0)
    expect((await buildMenubarPayloadForRange(range, { ...opts, accounts: ['verified-cli'] })).current.cost).toBe(3)
    expect((await buildMenubarPayloadForRange(range, { ...opts, accounts: ['unattributed'] })).current.cost).toBe(6)
    cache.days = [baseline]
    config = {}
    expect((await buildMenubarPayloadForRange(range, { ...opts, accounts: [rule.id] })).current.cost).toBe(0)
    expect((await buildMenubarPayloadForRange(range, { ...opts, accounts: ['unattributed'] })).current.cost).toBe(9)
    config = { accountBackfillRules: [rule], harnessAccountFallback: true }
    const tool = await buildMenubarPayloadForRange(range, { ...opts, accounts: ['harness:claude'] })
    const known = await buildMenubarPayloadForRange(range, { ...opts, accounts: [rule.id] })
    const remaining = await buildMenubarPayloadForRange(range, { ...opts, accounts: ['unattributed'] })
    expect([known.current.cost, tool.current.cost, remaining.current.cost]).toEqual([2, 7, 0])
    expect(known.current.calls + tool.current.calls + remaining.current.calls).toBe(all.current.calls)
  })

  it('reconciles complete mirrored account evidence before applying harness fallback', async () => {
    vi.spyOn(configModule, 'readConfig').mockResolvedValue({ harnessAccountFallback: true })
    const now = new Date(), day = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 2, 12)
    const older = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 3, 12)
    const partialDate = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 4, 12)
    const home = { id: 'home', name: 'Home' }, other = { id: 'other', name: 'Other' }
    const make = (id: string, device: typeof home, timestamp: string, account: string, costUSD: number) => makeSession({
      sessionId: id, project: 'p', projectPath: '/p', provider: 'codex', model: 'gpt', costUSD, timestamp, device,
      account: { id: account, provider: 'codex', label: account },
    })
    const a = make('a', home, day.toISOString(), 'a', 2)
    const b = make('b', home, day.toISOString(), 'b', 3)
    const c = make('c', other, day.toISOString(), 'a', 4)
    const expired = make('expired', home, older.toISOString(), 'unattributed', 5)
    const partial = make('partial', home, partialDate.toISOString(), 'a', 6)
    const partialOld = structuredClone(partial); partialOld.account = { id: 'unattributed', provider: 'codex', label: 'unattributed' }
    const missing = make('missing', home, partialDate.toISOString(), 'unattributed', 7)
    const oldA = structuredClone(a); oldA.account = { id: 'unattributed', provider: 'codex', label: 'unattributed' }
    const project = (sessions: SessionSummary[]) => [{ project: 'p', projectPath: '/p', sessions } as ProjectSummary]
    await store.upsertDeviceMeta({ id: home.id, name: home.name, registeredAt: now.toISOString() })
    await store.upsertDeviceMeta({ id: other.id, name: other.name, registeredAt: now.toISOString() })
    await store.upsertDailyEntries(home.id, aggregateProjectsIntoDays(project([oldA, b, expired, partialOld, missing])))
    await store.upsertDailyEntries(other.id, aggregateProjectsIntoDays(project([c])))
    await store.upsertSessions(home.id, [{ ...a, updatedAt: a.lastTimestamp }, { ...b, updatedAt: b.lastTimestamp }, { ...partial, updatedAt: partial.lastTimestamp }])
    await store.upsertSessions(other.id, [{ ...c, updatedAt: c.lastTimestamp }])
    const range = { label: 'History', range: { start: new Date(partialDate.getFullYear(), partialDate.getMonth(), partialDate.getDate()), end: new Date(day.getFullYear(), day.getMonth(), day.getDate(), 23, 59, 59, 999) } }
    const opts = { devices: ['all'], provider: 'all', mirrorStore: store, localDevice: { id: 'local', name: 'Local' } }
    const all = await buildDurablePeriod(range, opts)
    const aa = await buildDurablePeriod(range, { ...opts, accounts: ['a'] })
    const bb = await buildDurablePeriod(range, { ...opts, accounts: ['b'] })
    const harness = await buildDurablePeriod(range, { ...opts, accounts: ['harness:codex'] })
    expect(all.data.cost).toBe(27)
    expect(aa.data.cost).toBe(6)
    expect(bb.data.cost).toBe(3)
    expect(harness.data.cost).toBe(18)
    expect(aa.data.calls + bb.data.calls + harness.data.calls).toBe(all.data.calls)
    expect(aa.data.inputTokens + bb.data.inputTokens + harness.data.inputTokens).toBe(all.data.inputTokens)
  })

  it.each([
    { duplicate: true, completeNamed: true, calls: 2, cost: 6 },
    { duplicate: false, completeNamed: true, calls: 3, cost: 8 },
    { duplicate: true, completeNamed: false, calls: 2, cost: 6 },
    { duplicate: false, completeNamed: false, calls: 3, cost: 8 },
  ])('uses surviving same-account evidence for cross-device deduplication: $duplicate / $completeNamed', async ({ duplicate, completeNamed, calls, cost }) => {
    vi.spyOn(configModule, 'readConfig').mockResolvedValue({ harnessAccountFallback: true })
    const now = new Date(), date = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 2, 12), ts = date.toISOString()
    const a = { id: 'a-device', name: 'A' }, b = { id: 'b-device', name: 'B' }
    const make = (id: string, device: typeof a, account: string, costUSD: number) => makeSession({
      sessionId: id, project: 'p', projectPath: '/p', provider: 'codex', model: 'gpt', costUSD, timestamp: ts, device,
      account: { id: account, provider: 'codex', label: account },
    })
    const known = make('same', a, 'account-a', 2)
    const expired = make('expired', a, 'unattributed', 3)
    const second = make('second', a, 'account-a', 4)
    const other = make(duplicate ? 'same' : 'different', b, 'account-a', 2)
    const daily = aggregateProjectsIntoDays([{ project: 'p', projectPath: '/p', sessions: [known, second, expired] } as ProjectSummary])
    for (const device of [a, b]) await store.upsertDeviceMeta({ ...device, registeredAt: ts })
    await store.upsertDailyEntries(a.id, daily)
    await store.upsertSessions(a.id, [{ ...known, updatedAt: ts }, ...(completeNamed ? [{ ...second, updatedAt: ts }] : [])])
    await store.upsertSessions(b.id, [{ ...other, updatedAt: new Date(date.getTime() + 1000).toISOString() }])
    const range = { label: 'day', range: { start: new Date(date.getFullYear(), date.getMonth(), date.getDate()), end: new Date(date.getFullYear(), date.getMonth(), date.getDate(), 23, 59, 59, 999) } }
    const opts = { devices: ['all'], provider: 'all', mirrorStore: store, localDevice: { id: 'local', name: 'Local' }, accounts: ['account-a'] }
    const result = await buildDurablePeriod(range, opts)
    expect(result.data.calls).toBe(calls)
    expect(result.data.cost).toBe(cost)
  })

  it('keeps unresolved durable account slices within the selected project', async () => {
    vi.spyOn(configModule, 'readConfig').mockResolvedValue({ harnessAccountFallback: true })
    const date = new Date(); date.setDate(date.getDate() - 2); date.setHours(12, 0, 0, 0)
    const stamp = date.toISOString(), device = { id: 'remote', name: 'Remote' }
    const make = (id: string, project: string, account: string, costUSD: number) => makeSession({
      sessionId: id, project, projectPath: `/work/${project}`, provider: 'codex', model: 'gpt', costUSD,
      timestamp: stamp, device, account: { id: account, provider: 'codex', label: account },
    })
    const a = make('a', 'alpha', 'named', 2), b = make('b', 'beta', 'named', 9), hidden = make('hidden', 'alpha', 'unattributed', 3)
    const projects = [a, b, hidden].map(session => ({ project: session.project, projectPath: session.workingDirectory!, sessions: [session] } as ProjectSummary))
    await store.upsertDeviceMeta({ ...device, registeredAt: stamp })
    await store.upsertDailyEntries(device.id, aggregateProjectsIntoDays(projects))
    await store.upsertSessions(device.id, [{ ...a, updatedAt: stamp }, { ...b, updatedAt: stamp }])
    const range = { label: 'day', range: { start: new Date(date.getFullYear(), date.getMonth(), date.getDate()), end: new Date(date.getFullYear(), date.getMonth(), date.getDate(), 23, 59, 59, 999) } }
    const options = { devices: ['all'], provider: 'all', mirrorStore: store, localDevice: { id: 'local', name: 'Local' }, accounts: ['named'] }
    const alpha = await buildDurablePeriod(range, { ...options, project: ['alpha'] })
    const beta = await buildDurablePeriod(range, { ...options, project: ['beta'] })
    expect(alpha.data.cost).toBe(2)
    expect(beta.data.cost).toBe(9)
    expect(alpha.liveProjects.flatMap(project => project.sessions).every(session => session.project === 'alpha')).toBe(true)
    expect(beta.liveProjects.flatMap(project => project.sessions).every(session => session.project === 'beta')).toBe(true)
  })

  it('retains durable session occupancy when complete Codex evidence has one named account', async () => {
    vi.spyOn(configModule, 'readConfig').mockResolvedValue({ harnessAccountFallback: true })
    const now = new Date(), date = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 2, 12), ts = date.toISOString()
    const remote = { id: 'home', name: 'Home' }
    const known = makeSession({ sessionId: 's', project: 'p', projectPath: '/p', provider: 'codex', model: 'gpt', costUSD: 2, timestamp: ts, device: remote, account: { id: 'named', provider: 'codex', label: 'Named' } })
    const legacy = structuredClone(known); legacy.account = { id: 'unattributed', provider: 'codex', label: 'unattributed' }
    const day = aggregateProjectsIntoDays([{ project: 'p', projectPath: '/p', sessions: [legacy] } as ProjectSummary])[0]!
    day.sessions = 2; day.providers.codex!.sessions = 2
    day.byAccount!.unattributed!.sessions = 2; day.byAccount!.unattributed!.providers!.codex!.sessions = 2
    await store.upsertDeviceMeta({ ...remote, registeredAt: ts })
    await store.upsertDailyEntries(remote.id, [day])
    const stored = await store.readDailyEntries(remote.id)
    await store.upsertSessions(remote.id, [{ ...known, updatedAt: ts }])
    const range = { label: 'day', range: { start: new Date(date.getFullYear(), date.getMonth(), date.getDate()), end: new Date(date.getFullYear(), date.getMonth(), date.getDate(), 23, 59, 59, 999) } }
    const opts = { devices: [remote.id], provider: 'all', mirrorStore: store, localDevice: { id: 'local', name: 'Local' } }
    const named = await buildDurablePeriod(range, { ...opts, accounts: ['named'] })
    const harness = await buildDurablePeriod(range, { ...opts, accounts: ['harness:codex'] })
    expect(named.data.calls).toBe(1)
    expect(named.days[0]!.sessions).toBe(2)
    expect(harness.data.calls).toBe(0)
    expect(await store.readDailyEntries(remote.id)).toEqual(stored)
  })

  it('reconciles a historical Hermes day before account filtering despite project-label differences', async () => {
    const now = new Date(), date = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1, 12)
    const ts = date.toISOString(), remote = { id: 'home', name: 'Home' }
    const zcode = 'zcode-aaaaaaaaaaaa', codex = 'codex-bbbbbbbbbbbb'
    vi.spyOn(configModule, 'readConfig').mockResolvedValue({ hermesBillingAccounts: { zai: zcode, 'openai-codex': codex } })
    const main = makeSession({ sessionId: 'mixed', project: 'alpha', projectPath: '/work/alpha', provider: 'codex', model: 'gpt-5', costUSD: 1, timestamp: ts, device: remote, account: { id: zcode, provider: 'zcode', label: 'ZCode' } })
    const a = main.turns[0]!.assistantCalls[0]!
    a.provider = 'hermes'; a.hermesBillingChannel = 'zai'; a.account = { id: zcode, provider: 'zcode', label: 'ZCode' }
    const helper = structuredClone(main.turns[0]!), other = structuredClone(main.turns[0]!)
    helper.assistantCalls[0]!.costUSD = 2; helper.assistantCalls[0]!.hermesBillingChannel = 'openai-codex'; helper.assistantCalls[0]!.account = { id: codex, provider: 'codex', label: 'Codex' }; helper.assistantCalls[0]!.deduplicationKey = 'helper'
    other.assistantCalls[0]!.costUSD = 0.5; other.assistantCalls[0]!.hermesBillingChannel = 'zai'; other.assistantCalls[0]!.account = { id: zcode, provider: 'zcode', label: 'ZCode' }; other.assistantCalls[0]!.deduplicationKey = 'other'
    main.turns = [main.turns[0]!, helper, other]
    main.totalCostUSD = 3.5; main.apiCalls = 3; main.totalInputTokens = 3000; main.totalOutputTokens = 1500; main.totalCacheReadTokens = 600
    const legacy = structuredClone(main)
    legacy.account = { id: 'unattributed', provider: 'hermes', label: 'unattributed' }
    for (const turn of legacy.turns) delete turn.assistantCalls[0]!.account
    const old = aggregateProjectsIntoDays([{ project: 'alpha', projectPath: '/work/alpha', sessions: [legacy] } as ProjectSummary])[0]!
    old.providers.hermes.projects = { 'different-safe-label': { cost: 3.5, calls: 3, savingsUSD: 0, sessions: 1 } }
    await store.upsertDeviceMeta({ id: remote.id, name: remote.name, registeredAt: now.toISOString() })
    await store.upsertSessions(remote.id, [{ ...main, updatedAt: ts }])
    // A legacy mirror may already have persisted the same observation under
    // two profile names. Exercise the on-read path, not only new ingestion.
    const shard = join(root, 'mirrors', remote.id, 'sessions', `${ts.slice(0, 7)}.json`)
    const rows = JSON.parse(await readFile(shard, 'utf8'))
    const original = rows[0].turns[0].assistantCalls[0]
    original.deduplicationKey = 'hermes:code-dev:mixed'
    rows[0].turns[0].assistantCalls.push({ ...original, deduplicationKey: 'hermes:code:mixed' })
    await writeFile(shard, JSON.stringify(rows))
    await store.upsertDailyEntries(remote.id, [old])
    const originalDaily = await store.readDailyEntries(remote.id)
    const range = { label: 'Yesterday', range: { start: new Date(date.getFullYear(), date.getMonth(), date.getDate()), end: new Date(date.getFullYear(), date.getMonth(), date.getDate(), 23, 59, 59, 999) } }
    const opts = { devices: [remote.id], provider: 'hermes', mirrorStore: store, localDevice: { id: 'work', name: 'Work' } }
    const all = await buildDurablePeriod(range, opts)
    const allProviders = await buildDurablePeriod(range, { ...opts, provider: 'all' })
    const z = await buildDurablePeriod(range, { ...opts, accounts: [zcode] })
    const c = await buildDurablePeriod(range, { ...opts, accounts: [codex] })
    const unknown = await buildDurablePeriod(range, { ...opts, accounts: ['unattributed'] })
    expect(all.data.cost).toBeCloseTo(3.5)
    expect(allProviders.data.cost).toBeCloseTo(3.5)
    expect(allProviders.data.calls).toBe(3)
    expect(allProviders.data.inputTokens).toBe(3000)
    expect(z.data.cost).toBeCloseTo(1.5)
    expect(c.data.cost).toBeCloseTo(2)
    expect(unknown.data.cost).toBeCloseTo(0)
    expect(z.data.calls + c.data.calls + unknown.data.calls).toBe(all.data.calls)

    rows[0].turns[0].assistantCalls.pop()
    delete original.deduplicationKey
    await writeFile(shard, JSON.stringify(rows))

    // An actually unknown call stays unknown once full coverage is proven.
    delete other.assistantCalls[0]!.hermesBillingChannel
    other.assistantCalls[0]!.account = { id: 'unattributed', provider: 'hermes', label: 'unattributed' }
    await store.upsertSessions(remote.id, [{ ...main, updatedAt: ts }])
    const residualZ = await buildDurablePeriod(range, { ...opts, accounts: [zcode] })
    const residualUnknown = await buildDurablePeriod(range, { ...opts, accounts: ['unattributed'] })
    expect(residualZ.data.cost).toBeCloseTo(1)
    expect(residualUnknown.data.cost).toBeCloseTo(0.5)

    // An explicit source-date rule moves only the remaining unknown Hermes
    // slice, after channel reconciliation and without changing the mirror.
    const hermes = 'hermes-manual-aaaaaaaaaaaa'
    const nextDay = new Date(date.getFullYear(), date.getMonth(), date.getDate() + 1)
    const rule = { id: hermes, label: 'Hermes', provider: 'hermes', deviceId: remote.id, from: range.range.start.toISOString(), until: nextDay.toISOString(), dailyDate: old.date }
    const openCode = { ...rule, id: 'opencode-manual-aaaaaaaaaaaa', label: 'OpenCode', provider: 'opencode', deviceId: 'work' }
    vi.mocked(configModule.readConfig).mockResolvedValue({ hermesBillingAccounts: { zai: zcode, 'openai-codex': codex }, accountBackfillRules: [rule, openCode] })
    const mappedZ = await buildDurablePeriod(range, { ...opts, accounts: [zcode] })
    const mappedCodex = await buildDurablePeriod(range, { ...opts, accounts: [codex] })
    const mappedHermes = await buildDurablePeriod(range, { ...opts, accounts: [hermes] })
    const mappedUnknown = await buildDurablePeriod(range, { ...opts, accounts: ['unattributed'] })
    expect(mappedZ.data.cost).toBeCloseTo(1)
    expect(mappedCodex.data.cost).toBeCloseTo(2)
    expect(mappedHermes.data.cost).toBeCloseTo(0.5)
    expect(mappedUnknown.data.cost).toBe(0)
    expect(mappedZ.data.calls + mappedCodex.data.calls + mappedHermes.data.calls).toBe(all.data.calls)
    expect(mappedZ.data.inputTokens + mappedCodex.data.inputTokens + mappedHermes.data.inputTokens).toBe(all.data.inputTokens)
    expect(await store.readDailyEntries(remote.id)).toEqual(originalDaily)
    const payload = await buildMenubarPayloadForRange(range, { ...opts, optimize: false, timeline: false })
    expect(payload.availableAccounts?.some(a => a.id === hermes && a.label === 'Hermes')).toBe(true)
    expect(payload.availableAccounts?.some(a => a.id === openCode.id && a.label === 'OpenCode')).toBe(true)
    vi.mocked(configModule.readConfig).mockResolvedValue({ hermesBillingAccounts: { zai: zcode, 'openai-codex': codex } })

    // If an old source has disappeared, keep the full sealed unknown slice
    // instead of also overlaying partial known calls into named accounts.
    const partial = structuredClone(old)
    for (const holder of [partial, partial.providers.hermes, partial.byAccount!.unattributed!, partial.byAccount!.unattributed!.providers!.hermes!]) {
      holder.cost += 1; holder.calls += 1; holder.inputTokens! += 1000; holder.outputTokens! += 500; holder.cacheReadTokens! += 200
    }
    await store.upsertDailyEntries(remote.id, [partial])
    const uncertainAll = await buildDurablePeriod(range, opts)
    const uncertainZ = await buildDurablePeriod(range, { ...opts, accounts: [zcode] })
    const uncertainCodex = await buildDurablePeriod(range, { ...opts, accounts: [codex] })
    const uncertainUnknown = await buildDurablePeriod(range, { ...opts, accounts: ['unattributed'] })
    expect(uncertainAll.data.cost).toBeCloseTo(4.5)
    expect(uncertainZ.data.cost).toBe(0)
    expect(uncertainCodex.data.cost).toBe(0)
    expect(uncertainUnknown.data.cost).toBeCloseTo(4.5)

    // A different device may have valid live usage but no sealed day yet.
    // Its data must survive the first device's unresolved legacy slice.
    const otherDevice = { id: 'other-device', name: 'Other' }
    const otherSession = structuredClone(main)
    otherSession.sessionId = 'other-session'
    otherSession.device = otherDevice
    otherSession.turns = [structuredClone(main.turns[0]!)]
    otherSession.turns[0]!.assistantCalls[0]!.costUSD = 5
    otherSession.totalCostUSD = 5
    otherSession.apiCalls = 1
    await store.upsertDeviceMeta({ id: otherDevice.id, name: otherDevice.name, registeredAt: now.toISOString() })
    await store.upsertSessions(otherDevice.id, [{ ...otherSession, updatedAt: ts }])
    const combinedOpts = { ...opts, devices: [remote.id, otherDevice.id] }
    const combinedAll = await buildDurablePeriod(range, combinedOpts)
    const combinedZ = await buildDurablePeriod(range, { ...combinedOpts, accounts: [zcode] })
    const combinedUnknown = await buildDurablePeriod(range, { ...combinedOpts, accounts: ['unattributed'] })
    expect(combinedAll.data.cost).toBeCloseTo(9.5)
    expect(combinedZ.data.cost).toBeCloseTo(5)
    expect(combinedUnknown.data.cost).toBeCloseTo(4.5)
  })

  it('populates byAccount and nested byAccount[*].providers in aggregateProjectsIntoDays', () => {
    const s1 = makeSession({
      sessionId: 's1',
      project: 'alpha',
      projectPath: '/work/alpha',
      provider: 'claude',
      model: 'claude-sonnet-4-5',
      costUSD: 4.0,
      timestamp: '2026-12-01T12:00:00.000Z',
      device: { id: 'dev-remote', name: 'Studio' },
      account: { id: 'acc-work', provider: 'claude', label: 'Work' },
    })
    const s2 = makeSession({
      sessionId: 's2',
      project: 'beta',
      projectPath: '/work/beta',
      provider: 'codex',
      model: 'gpt-5',
      costUSD: 6.0,
      timestamp: '2026-12-01T14:00:00.000Z',
      device: { id: 'dev-remote', name: 'Studio' },
      account: { id: 'acc-work', provider: 'codex', label: 'Work' },
    })
    const s3 = makeSession({
      sessionId: 's3',
      project: 'alpha',
      projectPath: '/work/alpha',
      provider: 'claude',
      model: 'claude-sonnet-4-5',
      costUSD: 9.0,
      timestamp: '2026-12-01T16:00:00.000Z',
      device: { id: 'dev-remote', name: 'Studio' },
      account: { id: 'acc-personal', provider: 'claude', label: 'Personal' },
    })

    const projects: ProjectSummary[] = [
      {
        project: 'alpha',
        projectPath: '/work/alpha',
        sessions: [s1, s3],
        totalCostUSD: 13,
        totalSavingsUSD: 0,
        totalInputTokens: 2000,
        totalOutputTokens: 1000,
        totalCacheReadTokens: 400,
        totalCacheWriteTokens: 0,
        totalApiCalls: 2,
      },
      {
        project: 'beta',
        projectPath: '/work/beta',
        sessions: [s2],
        totalCostUSD: 6,
        totalSavingsUSD: 0,
        totalInputTokens: 1000,
        totalOutputTokens: 500,
        totalCacheReadTokens: 200,
        totalCacheWriteTokens: 0,
        totalApiCalls: 1,
      },
    ]

    const days = aggregateProjectsIntoDays(projects)
    expect(days).toHaveLength(1)
    const day = days[0]!
    expect(day.byAccount).toBeDefined()
    expect(day.byAccount!['acc-work']!.cost).toBeCloseTo(10, 6)
    expect(day.byAccount!['acc-work']!.providers?.claude?.cost).toBeCloseTo(4, 6)
    expect(day.byAccount!['acc-work']!.providers?.codex?.cost).toBeCloseTo(6, 6)
    expect(day.byAccount!['acc-personal']!.cost).toBeCloseTo(9, 6)
    expect(day.byAccount!['acc-personal']!.providers?.claude?.cost).toBeCloseTo(9, 6)
  })

  it('slices historical mirrored days across Device × Account × Provider × Project and emits selector catalogs', async () => {
    const histDay = '2025-06-15'
    const sWorkClaudeAlpha = makeSession({
      sessionId: 'hist-1',
      project: 'alpha',
      projectPath: '/work/alpha',
      provider: 'claude',
      model: 'claude-sonnet-4-5',
      costUSD: 4.5,
      timestamp: `${histDay}T12:00:00.000Z`,
      device: { id: 'dev-remote', name: 'Studio' },
      account: { id: 'acc-work', provider: 'claude', label: 'Work' },
    })
    const sWorkCodexBeta = makeSession({
      sessionId: 'hist-2',
      project: 'beta',
      projectPath: '/work/beta',
      provider: 'codex',
      model: 'gpt-5',
      costUSD: 6.5,
      timestamp: `${histDay}T13:00:00.000Z`,
      device: { id: 'dev-remote', name: 'Studio' },
      account: { id: 'acc-work', provider: 'codex', label: 'Work' },
    })
    const sPersonalClaudeAlpha = makeSession({
      sessionId: 'hist-3',
      project: 'alpha',
      projectPath: '/work/alpha',
      provider: 'claude',
      model: 'claude-sonnet-4-5',
      costUSD: 9.0,
      timestamp: `${histDay}T14:00:00.000Z`,
      device: { id: 'dev-remote', name: 'Studio' },
      account: { id: 'acc-personal', provider: 'claude', label: 'Personal' },
    })

    const days = aggregateProjectsIntoDays([
      {
        project: 'alpha',
        projectPath: '/work/alpha',
        sessions: [sWorkClaudeAlpha, sPersonalClaudeAlpha],
        totalCostUSD: 13.5,
        totalSavingsUSD: 0,
        totalInputTokens: 2000,
        totalOutputTokens: 1000,
        totalCacheReadTokens: 400,
        totalCacheWriteTokens: 0,
        totalApiCalls: 2,
      },
      {
        project: 'beta',
        projectPath: '/work/beta',
        sessions: [sWorkCodexBeta],
        totalCostUSD: 6.5,
        totalSavingsUSD: 0,
        totalInputTokens: 1000,
        totalOutputTokens: 500,
        totalCacheReadTokens: 200,
        totalCacheWriteTokens: 0,
        totalApiCalls: 1,
      },
    ])

    await store.upsertDailyEntries('dev-remote', days)
    await store.upsertDeviceMeta({
      id: 'dev-remote',
      name: 'Studio',
      registeredAt: '2026-12-09T00:00:00.000Z',
      lastSyncAt: '2026-12-09T00:00:00.000Z',
      online: true,
      accounts: [
        { id: 'acc-work', provider: 'claude', label: 'Work' },
        { id: 'acc-personal', provider: 'claude', label: 'Personal' },
      ],
    })

    const periodInfo = {
      label: 'Jun 15',
      range: {
        start: new Date(`${histDay}T00:00:00`),
        end: new Date(`${histDay}T23:59:59.999`),
      },
    }

    // Filter by Device (dev-remote) × Account (by label 'Work') × Provider ('claude') × Project ('alpha')
    const combined = await buildDurablePeriod(periodInfo, {
      devices: ['dev-remote'],
      accounts: ['Work'],
      provider: 'claude',
      project: ['alpha'],
      mirrorStore: store,
      localDevice: { id: 'dev-local', name: 'Laptop' },
    })
    expect(combined.data.cost).toBeCloseTo(4.5, 6)
    expect(combined.data.calls).toBe(1)

    // Filter by Device (dev-remote) × Account (acc-work) × Provider ('codex') × Project ('beta')
    const codexBeta = await buildDurablePeriod(periodInfo, {
      devices: ['dev-remote'],
      accounts: ['acc-work'],
      provider: 'codex',
      project: ['beta'],
      mirrorStore: store,
      localDevice: { id: 'dev-local', name: 'Laptop' },
    })
    expect(codexBeta.data.cost).toBeCloseTo(6.5, 6)
    expect(codexBeta.data.calls).toBe(1)

    // Menubar payload exposes availableDevices, availableAccounts, and activeFilter
    const payload = await buildMenubarPayloadForRange(periodInfo, {
      devices: ['all'],
      accounts: ['Work'],
      optimize: false,
      timeline: false,
      mirrorStore: store,
      localDevice: { id: 'dev-local', name: 'Laptop' },
    })
    expect(payload.availableDevices?.map(d => d.id)).toEqual(['dev-local', 'dev-remote'])
    expect(payload.availableAccounts?.some(a => a.id === 'acc-work')).toBe(true)
    expect(payload.availableAccounts?.some(a => a.id === 'acc-personal')).toBe(true)
    expect(payload.activeFilter).toEqual({ devices: ['all'], accounts: ['Work'] })
  })

  it('loads rolling mirrored history for a Today headline with the same filters', async () => {
    const now = new Date()
    const atDay = (offset: number) => new Date(now.getFullYear(), now.getMonth(), now.getDate() - offset, 12).toISOString()
    const dateAt = (offset: number) => {
      const date = new Date(now.getFullYear(), now.getMonth(), now.getDate() - offset)
      return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`
    }
    const device = { id: 'dev-remote', name: 'Studio' }
    const account = { id: 'acc-work', provider: 'claude', label: 'Work' }
    const session = (id: string, offset: number, costUSD: number, changes: Partial<Parameters<typeof makeSession>[0]> = {}) => makeSession({
      sessionId: id, project: 'alpha', projectPath: '/work/alpha', provider: 'claude', model: 'claude-sonnet-4-5',
      costUSD, timestamp: atDay(offset), device, account, ...changes,
    })
    const today = session('today', 0, 2, { timestamp: now.toISOString() })
    const yesterday = session('yesterday', 1, 4)
    const earlier = session('earlier', 2, 3)
    const wrongProject = session('wrong-project', 1, 20, { project: 'beta', projectPath: '/work/beta' })
    const wrongAccount = session('wrong-account', 1, 30, { account: { id: 'personal', provider: 'claude', label: 'Personal' } })
    const wrongProvider = session('wrong-provider', 1, 40, { provider: 'codex', model: 'gpt-5' })
    const all = [today, yesterday, earlier, wrongProject, wrongAccount, wrongProvider]
    await store.upsertDeviceMeta({ id: device.id, name: device.name, registeredAt: now.toISOString(), lastSyncAt: now.toISOString(), accounts: [account] })
    await store.upsertSessions(device.id, [{ ...today, updatedAt: now.toISOString() }])
    await store.upsertDailyEntries(device.id, aggregateProjectsIntoDays(all.map(s => ({ project: s.project, projectPath: s.projectPath, sessions: [s] } as ProjectSummary))))
    const other = session('other-device', 1, 50, { device: { id: 'other', name: 'Other' } })
    await store.upsertDailyEntries('other', aggregateProjectsIntoDays([{ project: other.project, projectPath: other.projectPath, sessions: [other] } as ProjectSummary]))

    const payload = await buildMenubarPayloadForRange({ label: 'Today', range: { start: new Date(now.getFullYear(), now.getMonth(), now.getDate()), end: now } }, {
      devices: [device.id], accounts: ['Work'], provider: 'claude', project: ['alpha'], mirrorStore: store,
      localDevice: { id: 'local-device', name: 'Laptop' }, optimize: false, timeline: false,
    })
    expect(payload.current.cost).toBe(2)
    expect(payload.current.calls).toBe(1)
    expect(payload.current.sessions).toBe(1)
    expect(payload.history.daily.map(({ date, cost, calls }) => ({ date, cost, calls }))).toEqual([
      { date: dateAt(2), cost: 3, calls: 1 },
      { date: dateAt(1), cost: 4, calls: 1 },
      { date: dateAt(0), cost: 2, calls: 1 },
    ])

    const allProviders = await buildMenubarPayloadForRange({ label: 'Today', range: { start: new Date(now.getFullYear(), now.getMonth(), now.getDate()), end: now } }, {
      devices: [device.id], accounts: ['Work'], mirrorStore: store,
      localDevice: { id: 'local-device', name: 'Laptop' }, optimize: false, timeline: false,
    })
    expect(allProviders.current.cost).toBe(2)
    expect(allProviders.streak).toBe(3)
    expect(allProviders.history.daily.find(day => day.date === dateAt(1))?.cost).toBe(64)

    const historical = await buildMenubarPayloadForRange({ label: 'Earlier', range: {
      start: new Date(now.getFullYear(), now.getMonth(), now.getDate() - 2),
      end: new Date(now.getFullYear(), now.getMonth(), now.getDate() - 2, 23, 59, 59, 999),
    } }, {
      devices: [device.id], accounts: ['Work'], provider: 'claude', project: ['alpha'], mirrorStore: store,
      localDevice: { id: 'local-device', name: 'Laptop' }, optimize: false, timeline: false,
    })
    expect(historical.current.cost).toBe(3)
    expect(historical.history.daily.map(day => day.date)).toEqual([dateAt(2), dateAt(1)])
  })
})
