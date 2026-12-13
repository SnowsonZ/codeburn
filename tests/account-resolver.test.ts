import { mkdtemp, mkdir, readFile, rm, stat, writeFile } from 'fs/promises'
import { tmpdir } from 'os'
import { dirname, join } from 'path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ProjectSummary, SessionSummary } from '../src/types.js'

function makeSession(overrides: Partial<SessionSummary> & { provider?: string } = {}): SessionSummary {
  const provider = overrides.provider ?? 'codex'
  const { provider: _p, ...rest } = overrides
  return {
    sessionId: 'sess-1',
    project: 'demo',
    firstTimestamp: '2026-12-09T10:00:00.000Z',
    lastTimestamp: '2026-12-09T10:15:00.000Z',
    totalCostUSD: 1.5,
    totalSavingsUSD: 0,
    totalInputTokens: 1000,
    totalOutputTokens: 500,
    totalReasoningTokens: 0,
    totalCacheReadTokens: 0,
    totalCacheWriteTokens: 0,
    apiCalls: 2,
    turns: [
      {
        userMessage: 'hello',
        timestamp: '2026-12-09T10:00:00.000Z',
        sessionId: 'sess-1',
        category: 'coding',
        retries: 0,
        hasEdits: true,
        assistantCalls: [
          {
            provider,
            model: 'gpt-5',
            usage: {
              inputTokens: 1000,
              outputTokens: 500,
              cacheCreationInputTokens: 0,
              cacheReadInputTokens: 0,
              cachedInputTokens: 0,
              reasoningTokens: 0,
              webSearchRequests: 0,
            },
            costUSD: 1.5,
            tools: [],
            mcpTools: [],
            skills: [],
            subagentTypes: [],
            hasAgentSpawn: false,
            hasPlanMode: false,
            speed: 'standard',
            timestamp: '2026-12-09T10:00:00.000Z',
            bashCommands: [],
            deduplicationKey: 'k1',
          },
        ],
      },
    ],
    modelBreakdown: {
      'gpt-5': {
        calls: 2,
        costUSD: 1.5,
        savingsUSD: 0,
        tokens: {
          inputTokens: 1000,
          outputTokens: 500,
          cacheCreationInputTokens: 0,
          cacheReadInputTokens: 0,
          cachedInputTokens: 0,
          reasoningTokens: 0,
          webSearchRequests: 0,
        },
      },
    },
    toolBreakdown: {},
    mcpBreakdown: {},
    bashBreakdown: {},
    categoryBreakdown: {
      coding: { turns: 1, costUSD: 1.5, savingsUSD: 0, retries: 0, editTurns: 1, oneShotTurns: 1 },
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
    ...rest,
  }
}

function makeProject(sessions: SessionSummary[]): ProjectSummary {
  return {
    project: 'demo',
    projectPath: '/tmp/demo',
    sessions,
    totalCostUSD: sessions.reduce((s, x) => s + x.totalCostUSD, 0),
    totalSavingsUSD: 0,
    totalApiCalls: sessions.reduce((s, x) => s + x.apiCalls, 0),
    totalProxiedCostUSD: 0,
  }
}

describe('AccountResolver', () => {
  it('bounds explicit rules to fully contained sessions and ignores the unresolved placeholder', async () => {
    const { resolveSessionAccount } = await import('../src/account-resolver.js')
    const rule = { id: 'codex-a', label: 'A', provider: 'codex', deviceId: 'dev', from: '2026-12-09T10:00:00Z', until: '2026-12-09T11:00:00Z' }
    const context = { deviceId: 'dev', config: { accountBackfillRules: [rule] }, accountLog: { version: 1 as const, entries: [] }, claudeLog: null }
    const session = makeSession({ account: { id: 'unattributed', label: 'unattributed', provider: 'codex' } })
    expect(resolveSessionAccount(session, context).id).toBe('codex-a')
    expect(resolveSessionAccount({ ...session, lastTimestamp: rule.until }, context).id).toBe('unattributed')
    expect(resolveSessionAccount({ ...session, account: { id: 'verified', label: 'Verified', provider: 'codex' } }, context).id).toBe('verified')
    expect(resolveSessionAccount(session, { ...context, config: { accountBackfillRules: [{ ...rule, until: undefined } as unknown as typeof rule] } }).id).toBe('unattributed')
    expect(resolveSessionAccount(session, { ...context, config: { accountBackfillRules: [{ ...rule, deviceId: '' }] } }).id).toBe('unattributed')
  })

  it('attributes the in-range calls of a clipped boundary session only', async () => {
    const { resolveSessionAccount } = await import('../src/account-resolver.js')
    const { filterProjectsByDateRange } = await import('../src/parser.js')
    const inside = makeSession()
    const outside = structuredClone(inside.turns[0]!)
    outside.timestamp = '2026-12-09T09:59:00Z'
    outside.assistantCalls[0]!.timestamp = outside.timestamp
    const session = { ...inside, firstTimestamp: outside.timestamp, turns: [outside, ...inside.turns] }
    const config = { accountBackfillRules: [{ id: 'codex-a', label: 'A', provider: 'codex', deviceId: 'dev', from: '2026-12-09T10:00:00Z', until: '2026-12-09T11:00:00Z' }] }
    const ctx = { deviceId: 'dev', config, accountLog: { version: 1 as const, entries: [] }, claudeLog: null }
    expect(resolveSessionAccount(session, ctx).id).toBe('unattributed')
    const clipped = filterProjectsByDateRange([makeProject([session])], { start: new Date('2026-12-09T10:00:00Z'), end: new Date('2026-12-09T10:59:59.999Z') })[0]!.sessions[0]!
    expect(clipped.turns).toHaveLength(1)
    expect(resolveSessionAccount(clipped, ctx).id).toBe('codex-a')
  })

  it.each(['codex', 'zcode'])('splits %s boundary calls without inventing an account outside the window', async provider => {
    const { accountLogPath, applyAccounts, resolveSessionAccount } = await import('../src/account-resolver.js')
    const { filterProjectsByAccount, filterProjectsByDateRange } = await import('../src/parser.js')
    const { aggregateProjectsIntoDays } = await import('../src/day-aggregator.js')
    const session = makeSession({ provider, firstTimestamp: '2026-12-10T15:59:00Z', lastTimestamp: '2026-12-10T16:02:00Z' })
    const turn = session.turns[0]!
    turn.timestamp = session.firstTimestamp
    const original = turn.assistantCalls[0]!
    const calls = [
      { ...structuredClone(original), timestamp: '2026-12-10T15:59:00Z', costUSD: 1, usage: { ...original.usage, inputTokens: 10 } },
      { ...structuredClone(original), timestamp: '2026-12-10T16:00:00Z', costUSD: 2, usage: { ...original.usage, inputTokens: 20 } },
      { ...structuredClone(original), timestamp: '2026-12-10T16:01:00Z', costUSD: 3, usage: { ...original.usage, inputTokens: 30 }, account: { id: `${provider}-other`, provider, label: 'Other' } },
    ]
    turn.assistantCalls = calls
    const rule = { id: `${provider}-first`, label: 'First', provider, deviceId: 'dev', from: '2026-12-01T00:00:00Z', until: '2026-12-10T16:00:00Z' }
    const config = { accountBackfillRules: [rule] }
    const ctx = { deviceId: 'dev', config, accountLog: { version: 1 as const, entries: [] }, claudeLog: null }
    expect(resolveSessionAccount(session, ctx).id).toBe('unattributed')
    const originalCopy = structuredClone(session)
    const project = (await applyAccounts([makeProject([session])], { deviceId: 'dev', config, observe: false }))[0]!
    expect(session).toEqual(originalCopy)
    expect(project.sessions[0]!.turns[0]!.assistantCalls.map(c => c.account?.id)).toEqual([rule.id, 'unattributed', `${provider}-other`])
    for (const [id, cost, tokens] of [[rule.id, 1, 10], ['unattributed', 2, 20], [`${provider}-other`, 3, 30]] as const) {
      const filtered = filterProjectsByAccount([project], [id])
      expect(filtered[0]!.sessions[0]!.apiCalls).toBe(1)
      expect(filtered[0]!.sessions[0]!.totalCostUSD).toBe(cost)
      expect(filtered[0]!.sessions[0]!.totalInputTokens).toBe(tokens)
      const days = aggregateProjectsIntoDays([project])
      expect(days.reduce((sum, day) => sum + (day.byAccount?.[id]?.cost ?? 0), 0)).toBe(cost)
      const ranges = [
        { start: new Date('2026-12-10T00:00:00Z'), end: new Date('2026-12-10T15:59:59.999Z') },
        { start: new Date('2026-12-10T16:00:00Z'), end: new Date('2026-12-11T15:59:59.999Z') },
      ]
      const parts = ranges.flatMap(range => filterProjectsByAccount(filterProjectsByDateRange([project], range), [id]))
      expect(parts.flatMap(p => p.sessions).reduce((sum, s) => sum + s.apiCalls, 0)).toBe(1)
      expect(parts.flatMap(p => p.sessions).reduce((sum, s) => sum + s.totalCostUSD, 0)).toBe(cost)
      expect(parts.flatMap(p => p.sessions).reduce((sum, s) => sum + s.totalInputTokens, 0)).toBe(tokens)
    }
    const observedSession = structuredClone(session)
    delete observedSession.turns[0]!.assistantCalls[2]!.account
    const logPath = accountLogPath()
    await mkdir(dirname(logPath), { recursive: true })
    await writeFile(logPath, JSON.stringify({ version: 1, entries: [{ provider, deviceId: 'dev', accountId: `${provider}-observed`, observedAt: '2026-12-10T16:01:00Z' }] }))
    const observed = (await applyAccounts([makeProject([observedSession])], { deviceId: 'dev', config, observe: false }))[0]!
    expect(observed.sessions[0]!.turns[0]!.assistantCalls.map(c => c.account?.id)).toEqual([rule.id, 'unattributed', `${provider}-observed`])
  })

  it.each(['codex', 'zcode'])('resolves %s placeholder accounts using each call model', async provider => {
    const { applyAccounts } = await import('../src/account-resolver.js')
    const session = makeSession({ provider, firstTimestamp: '2026-12-10T15:58:00Z', lastTimestamp: '2026-12-10T16:01:00Z' })
    const turn = session.turns[0]!
    const base = turn.assistantCalls[0]!
    const placeholder = { id: `${provider}-unidentified-dev`, provider, label: 'Unknown' }
    turn.assistantCalls = [
      { ...structuredClone(base), model: 'gpt-5', timestamp: '2026-12-10T15:58:00Z', account: placeholder },
      { ...structuredClone(base), model: 'other-model', timestamp: '2026-12-10T15:59:00Z', account: placeholder },
      { ...structuredClone(base), model: 'gpt-5', timestamp: '2026-12-10T16:01:00Z', account: placeholder },
    ]
    turn.timestamp = session.firstTimestamp
    const rule = { id: `${provider}-first`, label: 'First', provider, deviceId: 'dev', modelPrefix: 'gpt-', from: '2026-12-01T00:00:00Z', until: '2026-12-10T16:00:00Z' }
    const project = (await applyAccounts([makeProject([session])], { deviceId: 'dev', config: { accountBackfillRules: [rule] }, observe: false }))[0]!
    expect(project.sessions[0]!.turns[0]!.assistantCalls.map(call => call.account?.id)).toEqual([rule.id, 'unattributed', 'unattributed'])
  })

  it('projects OpenCode calls across adjacent explicit day rules without moving other calls', async () => {
    const { applyAccounts } = await import('../src/account-resolver.js')
    const { filterProjectsByAccount } = await import('../src/parser.js')
    const session = makeSession({ provider: 'opencode', firstTimestamp: '2026-12-07T15:59:00Z', lastTimestamp: '2026-12-08T16:01:00Z' })
    const turn = session.turns[0]!, base = turn.assistantCalls[0]!
    turn.timestamp = session.firstTimestamp
    turn.assistantCalls = [
      ...Array.from({ length: 84 }, (_, i) => ({ ...structuredClone(base), timestamp: '2026-12-07T15:59:00Z', costUSD: i === 0 ? 0.014547108 : 0 })),
      ...Array.from({ length: 3 }, (_, i) => ({ ...structuredClone(base), timestamp: '2026-12-07T16:01:00Z', costUSD: i === 0 ? 0.00584628 : 0 })),
      { ...structuredClone(base), timestamp: '2026-12-08T16:01:00Z', costUSD: 0.25 },
      { ...structuredClone(base), timestamp: '2026-12-07T15:59:00Z', costUSD: 0.5, account: { id: 'verified', provider: 'opencode', label: 'Verified' } },
    ]
    const common = { id: 'opencode-manual', label: 'OpenCode', provider: 'opencode', deviceId: 'dev' }
    const rules = [
      { ...common, dailyDate: '2026-12-07', from: '2026-12-06T16:00:00Z', until: '2026-12-07T16:00:00Z' },
      { ...common, dailyDate: '2026-12-08', from: '2026-12-07T16:00:00Z', until: '2026-12-08T16:00:00Z' },
    ]
    const original = structuredClone(session)
    const project = (await applyAccounts([makeProject([session])], { deviceId: 'dev', config: { accountBackfillRules: rules }, observe: false }))[0]!
    const named = filterProjectsByAccount([project], [common.id])[0]!.sessions[0]!
    expect(named.apiCalls).toBe(87)
    expect(named.totalCostUSD).toBeCloseTo(0.020393388, 9)
    expect(filterProjectsByAccount([project], ['unattributed'])[0]!.sessions[0]!.totalCostUSD).toBe(0.25)
    expect(filterProjectsByAccount([project], ['verified'])[0]!.sessions[0]!.totalCostUSD).toBe(0.5)
    expect(session).toEqual(original)
    const other = (await applyAccounts([makeProject([session])], { deviceId: 'other', config: { accountBackfillRules: rules }, observe: false }))[0]!
    expect(other.sessions[0]!.turns[0]!.assistantCalls[0]!.account).toBeUndefined()
  })

  it('attributes mixed Hermes calls by exact channel while preserving the session and provider', async () => {
    const { applyAccounts } = await import('../src/account-resolver.js')
    const { filterProjectsByAccount } = await import('../src/parser.js')
    const { aggregateProjectsIntoDays } = await import('../src/day-aggregator.js')
    const { reconcileProviderAccountDays } = await import('../src/daily-cache.js')
    const { sanitizeOutboundSession } = await import('../src/hub/types.js')
    const base = makeSession({ provider: 'hermes', account: { id: 'unattributed', label: 'unattributed', provider: 'hermes' } })
    const main = base.turns[0]!
    main.assistantCalls[0]!.hermesBillingChannel = 'zai'
    const helper = structuredClone(main)
    helper.assistantCalls[0]!.hermesBillingChannel = 'openai-codex'
    helper.assistantCalls[0]!.costUSD = 2
    helper.assistantCalls[0]!.supplementaryAccounting = true
    helper.assistantCalls[0]!.deduplicationKey = 'helper'
    const missing = structuredClone(helper)
    delete missing.assistantCalls[0]!.hermesBillingChannel
    missing.assistantCalls[0]!.costUSD = 3
    missing.assistantCalls[0]!.deduplicationKey = 'missing'
    base.turns = [main, helper, missing]
    const zcode = 'zcode-aaaaaaaaaaaa', codex = 'codex-bbbbbbbbbbbb'
    const config = { hermesBillingAccounts: { zai: zcode, 'openai-codex': codex }, accountAliases: { [codex]: 'ChatGPT' } }
    const [project] = await applyAccounts([makeProject([base])], { deviceId: 'dev', observe: false, config })
    const session = project!.sessions[0]!
    expect(session.sessionId).toBe(base.sessionId)
    expect(session.turns.flatMap(t => t.assistantCalls).map(c => [c.provider, c.account?.id])).toEqual([['hermes', zcode], ['hermes', codex], ['hermes', 'unattributed']])
    const [day] = aggregateProjectsIntoDays([project!])
    expect(day!.cost).toBe(6.5)
    expect(day!.providers.hermes.cost).toBe(6.5)
    expect(day!.byAccount?.[zcode]?.cost).toBe(1.5)
    expect(day!.byAccount?.[codex]?.cost).toBe(2)
    expect(day!.byAccount?.unattributed?.cost).toBe(3)
    const oldDay = aggregateProjectsIntoDays([makeProject([base])])[0]!
    const [reconciled] = reconcileProviderAccountDays([oldDay], [day!], 'hermes')
    expect(reconciled!.cost).toBe(oldDay.cost)
    expect(reconciled!.byAccount?.[codex]?.cost).toBe(2)
    const drift = structuredClone(oldDay)
    drift.byAccount!.unattributed!.cost += 0.25
    const [preservedDrift] = reconcileProviderAccountDays([drift], [day!], 'hermes')
    expect(preservedDrift!.byAccount?.unattributed?.cost).toBe(3.25)
    const partial = structuredClone(day!)
    partial.providers.hermes.cost -= 1
    expect(reconcileProviderAccountDays([oldDay], [partial], 'hermes')[0]).toEqual(oldDay)
    expect(reconcileProviderAccountDays([{ ...oldDay, byAccount: undefined }], [day!], 'hermes')[0]!.byAccount).toBeUndefined()
    const filtered = filterProjectsByAccount([project!], [codex])
    expect(filtered[0]!.sessions[0]!.turns.flatMap(t => t.assistantCalls)).toHaveLength(1)
    expect(filtered[0]!.sessions[0]!.totalCostUSD).toBe(2)
    expect(filtered[0]!.sessions[0]!.account).toMatchObject({ id: codex, provider: 'codex', label: 'ChatGPT' })
    const outbound = sanitizeOutboundSession(session)
    expect(outbound.turns[1]!.assistantCalls[0]!.hermesBillingChannel).toBe('openai-codex')
    expect(outbound.turns[1]!.assistantCalls[0]!.account?.provider).toBe('codex')
    expect(outbound.turns[1]!.assistantCalls[0]!.account?.label).toBe(codex.slice(0, 12))
    const [roundtrip] = await applyAccounts([makeProject([outbound])], { deviceId: 'dev', observe: false, config })
    expect(roundtrip!.sessions[0]!.turns[1]!.assistantCalls[0]!.account?.label).toBe('ChatGPT')
    const noCallAccounts = structuredClone(base)
    for (const turn of noCallAccounts.turns) for (const call of turn.assistantCalls) delete call.account
    const own = 'hermes-manual-aaaaaaaaaaaa'
    const rule = { id: own, label: 'Hermes', provider: 'hermes', deviceId: 'dev', from: '2026-12-09T00:00:00Z', until: '2026-12-10T00:00:00Z' }
    const [withFallback] = await applyAccounts([makeProject([noCallAccounts])], { deviceId: 'dev', observe: false, config: { ...config, accountBackfillRules: [rule] } })
    expect(withFallback!.sessions[0]!.turns.flatMap(t => t.assistantCalls).map(c => c.account?.id)).toEqual([zcode, codex, own])
    const crossing = structuredClone(noCallAccounts)
    crossing.lastTimestamp = rule.until
    crossing.turns[2]!.assistantCalls[0]!.timestamp = rule.until
    const [bounded] = await applyAccounts([makeProject([crossing])], { deviceId: 'dev', observe: false, config: { ...config, accountBackfillRules: [rule] } })
    expect(bounded!.sessions[0]!.turns.flatMap(t => t.assistantCalls).map(c => c.account?.id)).toEqual([zcode, codex, 'unattributed'])
    const malformed = structuredClone(session)
    ;(malformed.turns[0]!.assistantCalls[0] as any).hermesBillingChannel = 'https://secret.example/token'
    expect(sanitizeOutboundSession(malformed).turns[0]!.assistantCalls[0]!.hermesBillingChannel).toBeUndefined()
  })

  it('uses Antigravity fallback only for configured devices and preserves verified identities', async () => {
    const { resolveSessionAccount } = await import('../src/account-resolver.js')
    const id = 'antigravity-manual-aaaaaaaaaaaa'
    const config = { antigravityFallbackAccount: { id, deviceIds: ['dev'] } }
    const ctx = { deviceId: 'dev', config, accountLog: { version: 1 as const, entries: [] }, claudeLog: null }
    const session = makeSession({ provider: 'antigravity' })
    expect(resolveSessionAccount(session, ctx).id).toBe(id)
    expect(resolveSessionAccount(session, { ...ctx, deviceId: 'other' }).id).toBe('unattributed')
    expect(resolveSessionAccount({ ...session, account: { id: 'antigravity-bbbbbbbbbbbb', provider: 'antigravity', label: 'Verified' } }, ctx).id).toBe('antigravity-bbbbbbbbbbbb')
  })
  let fakeHome: string
  let prevHome: string | undefined

  beforeEach(async () => {
    fakeHome = await mkdtemp(join(tmpdir(), 'codeburn-acct-'))
    prevHome = process.env.HOME
    process.env.HOME = fakeHome
    vi.resetModules()
  })

  afterEach(async () => {
    if (prevHome === undefined) delete process.env.HOME
    else process.env.HOME = prevHome
    await rm(fakeHome, { recursive: true, force: true })
  })

  it('observes codex & zcode with irreversible short hashes (no plaintext secrets on disk) and enforces 0600', async () => {
    const { applyAccounts, accountLogPath } = await import('../src/account-resolver.js')
    const codexDir = join(fakeHome, '.codex')
    await mkdir(codexDir, { recursive: true })
    const rawToken = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ1c2VyLXNlY3JldC05OSIsImVtYWlsIjoic2VjcmV0QGV4YW1wbGUuY29tIn0.sig'
    await writeFile(
      join(codexDir, 'auth.json'),
      JSON.stringify({ tokens: { account_id: 'acct-secret-12345', id_token: rawToken } }),
      'utf-8',
    )

    const rawZcodeKey = 'sk-bigmodel-super-secret-key-987654321'
    const projects = [
      makeProject([
        makeSession({ sessionId: 'c1', provider: 'codex', firstTimestamp: '2026-12-09T12:00:00.000Z' }),
        makeSession({ sessionId: 'z1', provider: 'zcode', firstTimestamp: '2026-12-09T11:05:00.000Z' }),
      ]),
    ]

    const resolved = await applyAccounts(projects, {
      deviceId: 'dev-mbp',
      deviceName: 'MBP',
      now: new Date('2026-12-09T11:00:00.000Z'),
      codexAuthPath: join(codexDir, 'auth.json'),
      zcodeKeyProvider: () => rawZcodeKey,
    })

    const codexAcct = resolved[0]!.sessions[0]!.account!
    const zcodeAcct = resolved[0]!.sessions[1]!.account!
    expect(codexAcct.id).toMatch(/^codex-[0-9a-f]{12}$/)
    expect(zcodeAcct.id).toMatch(/^zcode-[0-9a-f]{12}$/)
    expect(resolved[0]!.sessions[0]!.device).toEqual({ id: 'dev-mbp', name: 'MBP' })

    const rawLog = await readFile(accountLogPath(), 'utf-8')
    expect(rawLog).not.toContain('acct-secret-12345')
    expect(rawLog).not.toContain('secret@example.com')
    expect(rawLog).not.toContain(rawToken)
    expect(rawLog).not.toContain(rawZcodeKey)

    const st = await stat(accountLogPath())
    expect(st.mode & 0o777).toBe(0o600)
  })

  it('bounds verified ZCode observations in time and never assigns earlier sessions', async () => {
    const { recordZcodeObservation, readAccountLog, resolveSessionAccount } = await import('../src/account-resolver.js')
    await recordZcodeObservation('dev', 'zcode-abcdef123456', '2026-12-09T11:00:00.000Z')
    const accountLog = await readAccountLog()
    const accountAt = (time: string) => resolveSessionAccount(makeSession({ provider: 'zcode', firstTimestamp: time }), {
      deviceId: 'dev', accountLog, claudeLog: null,
    }).id
    expect(accountAt('2026-12-09T10:59:59.000Z')).toBe('unattributed')
    expect(accountAt('2026-12-09T11:05:00.000Z')).toBe('zcode-abcdef123456')
    expect(accountAt('2026-12-09T11:10:01.000Z')).toBe('unattributed')
  })

  it('coalesces continuous observations without bridging an unobserved gap', async () => {
    const { recordZcodeObservation, readAccountLog, resolveSessionAccount } = await import('../src/account-resolver.js')
    const id = 'zcode-abcdef123456'
    await recordZcodeObservation('dev', id, '2026-12-09T11:00:00.000Z')
    await recordZcodeObservation('dev', id, '2026-12-09T11:02:00.000Z')
    await recordZcodeObservation('dev', id, '2026-12-09T11:04:00.000Z')
    await recordZcodeObservation('dev', id, '2026-12-09T11:30:00.000Z')
    const accountLog = await readAccountLog()
    expect(accountLog.entries).toHaveLength(2)
    expect(accountLog.entries[0]).toMatchObject({ observedAt: '2026-12-09T11:00:00.000Z', lastObservedAt: '2026-12-09T11:04:00.000Z' })
    const accountAt = (time: string) => resolveSessionAccount(makeSession({ provider: 'zcode', firstTimestamp: time }), { deviceId: 'dev', accountLog, claudeLog: null }).id
    expect(accountAt('2026-12-09T11:14:01.000Z')).toBe('unattributed')
    expect(accountAt('2026-12-09T11:30:00.000Z')).toBe(id)
  })

  it('serializes simultaneous writers without losing either observation', async () => {
    const { recordZcodeObservation, readAccountLog } = await import('../src/account-resolver.js')
    await Promise.all([
      recordZcodeObservation('dev-a', 'zcode-abcdef123456', '2026-12-09T11:00:00.000Z'),
      recordZcodeObservation('dev-b', 'zcode-123456abcdef', '2026-12-09T11:00:00.000Z'),
    ])
    expect((await readAccountLog()).entries.map(e => e.deviceId).sort()).toEqual(['dev-a', 'dev-b'])
  })

  it('preserves observations written by separate processes', async () => {
    const run = promisify(execFile)
    const source = "import { recordZcodeObservation } from './src/account-resolver.ts'; await recordZcodeObservation(process.argv[1], process.argv[2], '2026-12-09T11:00:00.000Z')"
    const child = (device: string, account: string) => run(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', source, device, account], { env: { ...process.env, HOME: fakeHome } })
    await Promise.all([child('dev-a', 'zcode-abcdef123456'), child('dev-b', 'zcode-123456abcdef')])
    const { readAccountLog } = await import('../src/account-resolver.js')
    expect((await readAccountLog()).entries.map(e => e.deviceId).sort()).toEqual(['dev-a', 'dev-b'])
  })

  it('enforces 4-level priority: native/legacy identity > observed log > accountRules (opencode/pi) > deviceDefaultAccounts > unattributed, then aliases', async () => {
    const { applyAccounts, ACCOUNT_UNATTRIBUTED } = await import('../src/account-resolver.js')

    const sNative = makeSession({
      sessionId: 's-native',
      provider: 'claude',
      identity: { hash: 'cl-legacy-123', label: 'Anthropic Org', plan: 'Max' },
    })

    const sOpenCode = makeSession({
      sessionId: 's-opencode',
      provider: 'opencode',
      modelBreakdown: {
        'claude-sonnet-4-5': {
          calls: 3,
          costUSD: 2,
          savingsUSD: 0,
          tokens: { inputTokens: 100, outputTokens: 50, cacheCreationInputTokens: 0, cacheReadInputTokens: 0, cachedInputTokens: 0, reasoningTokens: 0, webSearchRequests: 0 },
        },
      },
    })

    const sPi = makeSession({
      sessionId: 's-pi',
      provider: 'pi',
      workingDirectory: '/work/pi-corp/repo',
    })

    const sDefault = makeSession({
      sessionId: 's-default',
      provider: 'antigravity',
    })

    const sUnknown = makeSession({
      sessionId: 's-unknown',
      provider: 'cursor',
    })

    const resolved = await applyAccounts(
      [makeProject([sNative, sOpenCode, sPi, sDefault, sUnknown])],
      {
        deviceId: 'dev-home',
        observe: false,
        config: {
          accountRules: [
            { id: 'oc-claude', label: 'OpenCode Claude', provider: 'opencode', modelPrefix: 'claude-', plan: 'Pro' },
            { id: 'pi-work', label: 'Pi Work', provider: 'pi', deviceId: 'dev-home', configDir: '/work/pi-corp' },
          ],
          deviceDefaultAccounts: {
            'dev-home': { antigravity: 'ag-default' },
          },
          accountAliases: {
            'cl-legacy-123': 'Work Claude Max',
            'ag-default': 'Personal Antigravity',
          },
        },
      },
    )

    const sessions = resolved[0]!.sessions
    expect(sessions[0]!.account).toEqual({ id: 'cl-legacy-123', provider: 'claude', label: 'Work Claude Max', plan: 'Max' })
    expect(sessions[1]!.account).toEqual({ id: 'oc-claude', provider: 'opencode', label: 'OpenCode Claude', plan: 'Pro' })
    expect(sessions[2]!.account).toEqual({ id: 'pi-work', provider: 'pi', label: 'Pi Work' })
    expect(sessions[3]!.account).toEqual({ id: 'ag-default', provider: 'antigravity', label: 'Personal Antigravity' })
    expect(sessions[4]!.account).toEqual({ id: ACCOUNT_UNATTRIBUTED, provider: 'cursor', label: ACCOUNT_UNATTRIBUTED })
  })
})
