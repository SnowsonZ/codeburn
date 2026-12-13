import { describe, it, expect } from 'vitest'

import { aggregateAudit } from '../src/audit-report.js'
import { calculateCost } from '../src/models.js'
import type {
  ProjectSummary,
  SessionSummary,
  ClassifiedTurn,
  ParsedApiCall,
  TokenUsage,
  TaskCategory,
} from '../src/types.js'

function emptyTokens(): TokenUsage {
  return {
    inputTokens: 0,
    outputTokens: 0,
    cacheCreationInputTokens: 0,
    cacheReadInputTokens: 0,
    cachedInputTokens: 0,
    reasoningTokens: 0,
    webSearchRequests: 0,
  }
}

function makeCall(usage: Partial<TokenUsage>, costUSD: number, model = 'unknown-model-xyz', provider = 'claude'): ParsedApiCall {
  return {
    provider,
    model,
    usage: { ...emptyTokens(), ...usage },
    costUSD,
    tools: [],
    mcpTools: [],
    skills: [],
    hasAgentSpawn: false,
    hasPlanMode: false,
    speed: 'standard',
    timestamp: '2026-05-09T00:00:00.000Z',
    bashCommands: [],
    deduplicationKey: `${provider}-${model}-${costUSD}-${usage.inputTokens ?? 0}-${usage.cachedInputTokens ?? 0}`,
  }
}

function makeProject(calls: ParsedApiCall[]): ProjectSummary {
  const turn: ClassifiedTurn = {
    userMessage: 't',
    assistantCalls: calls,
    timestamp: '2026-05-09T00:00:00.000Z',
    sessionId: 's1',
    category: 'feature' as TaskCategory,
    retries: 0,
    hasEdits: false,
  }
  const session: SessionSummary = {
    sessionId: 's1',
    project: 'p',
    firstTimestamp: '2026-05-09T00:00:00.000Z',
    lastTimestamp: '2026-05-09T00:00:00.000Z',
    totalCostUSD: 0,
    totalInputTokens: 0,
    totalOutputTokens: 0,
    totalCacheReadTokens: 0,
    totalCacheWriteTokens: 0,
    apiCalls: 0,
    turns: [turn],
    modelBreakdown: {},
    toolBreakdown: {},
    mcpBreakdown: {},
    bashBreakdown: {},
    categoryBreakdown: {} as SessionSummary['categoryBreakdown'],
    skillBreakdown: {},
  }
  return { project: 'p', projectPath: 'p', sessions: [session], totalCostUSD: 0, totalApiCalls: 0 }
}

describe('aggregateAudit', () => {
  it('accounts for Fast and one-hour cache writes once at the per-request tier', async () => {
    const call = makeCall({ inputTokens: 1000, outputTokens: 200, reasoningTokens: 120, cacheCreationInputTokens: 1000,
      cacheReadInputTokens: 280000, cachedInputTokens: 280000 }, 0.502, 'gpt-5.6-sol', 'codex')
    call.speed = 'fast'
    call.cacheCreationOneHourTokens = 500
    const [row] = await aggregateAudit([makeProject([call])])
    // $0.008 input + $0.006 output + $0.013 writes + $0.224 reads.
    expect(row!.cost.input).toBeCloseTo(0.008, 10)
    expect(row!.cost.output).toBeCloseTo(0.006, 10)
    expect(row!.cost.cacheWrite).toBeCloseTo(0.013, 10)
    expect(row!.cost.cacheRead).toBeCloseTo(0.224, 10)
    expect(row!.cost.fastPremium).toBeCloseTo(0.251, 10)
    expect(row!.cost.recomputedTotalUSD).toBeCloseTo(0.502, 10)
    expect(row!.speedBreakdown?.fast).toMatchObject({ calls: 1, tokens: 282200, costUSD: 0.502 })
    expect(row!.speedBreakdown?.fast?.premiumUSD).toBeCloseTo(0.251, 10)
  })

  it('tiers the audit recompute per call, never on the bucket sum (#1076 review blocker)', async () => {
    // One 300k-prompt gpt-5.6 codex call (past the 272k tier) plus 200 small
    // calls whose SUM would blow far past the threshold. The per-call
    // recompute must tier only the big call; a bucket-sum tier would have
    // repriced all 201 and opened a phantom gap vs attributedCostUSD.
    const big = makeCall({ inputTokens: 300_000, outputTokens: 1_000 }, 300_000 * 8e-6 + 1_000 * 3e-5, 'gpt-5.6', 'codex')
    const small: ParsedApiCall[] = Array.from({ length: 200 }, (_, i) =>
      makeCall({ inputTokens: 1_000, outputTokens: 10 }, 1_000 * 4e-6 + 10 * 2e-5, 'gpt-5.6', 'codex'))
    const rows = await aggregateAudit([makeProject([big, ...small])])
    expect(rows).toHaveLength(1)
    const row = rows[0]!
    // Expected: the big call at tier rates (in 8e-6, out 3e-5) + the 200
    // small calls at base (in 4e-6, out 2e-5).
    const expected = 300_000 * 8e-6 + 1_000 * 3e-5 + 200 * (1_000 * 4e-6 + 10 * 2e-5)
    expect(row.cost.recomputedTotalUSD).toBeCloseTo(expected, 9)
    // attributed priced the same way at parse time, so the invariant holds.
    expect(row.attributedCostUSD).toBeCloseTo(expected, 9)
  })

  it('counts cache-write tokens toward the long-context threshold', async () => {
    const usage = { inputTokens: 0, cachedInputTokens: 200_000, cacheCreationInputTokens: 80_000, outputTokens: 1_000 }
    const cost = calculateCost('gpt-5.6-sol', 0, 1_000, 80_000, 200_000, 0, 'standard', 0, 'codex')
    const rows = await aggregateAudit([makeProject([makeCall(usage, cost, 'gpt-5.6-sol', 'codex')])])
    expect(rows[0]!.cost.recomputedTotalUSD).toBeCloseTo(cost, 12)
  })

  it('recomputes codex-auto-review per call date, matching the parse-time price', async () => {
    const before = { ...makeCall({ inputTokens: 1_000, outputTokens: 100 }, 1_000 * 2.5e-6 + 100 * 1.5e-5, 'codex-auto-review', 'codex'), timestamp: '2026-07-29T12:00:00Z' }
    const after = { ...makeCall({ inputTokens: 1_000, outputTokens: 100 }, 1_000 * 2e-7 + 100 * 1.2e-6, 'codex-auto-review', 'codex'), timestamp: '2026-07-30T12:00:00Z', deduplicationKey: 'after' }
    const rows = await aggregateAudit([makeProject([before, after])])
    expect(rows).toHaveLength(1)
    expect(rows[0]!.cost.recomputedTotalUSD).toBeCloseTo(rows[0]!.attributedCostUSD, 12)
  })

  it('keeps raw fields and exposes codeburn normalizations', async () => {
    const anthropicCall = makeCall({ inputTokens: 100, outputTokens: 50, reasoningTokens: 10, cacheReadInputTokens: 200 }, 0.5)
    const openaiCall = makeCall({ inputTokens: 100, outputTokens: 50, cachedInputTokens: 300 }, 0.5)
    const rows = await aggregateAudit([makeProject([anthropicCall, openaiCall])])

    expect(rows).toHaveLength(1)
    const r = rows[0]!
    // raw fields are summed untouched
    expect(r.raw.inputTokens).toBe(200)
    expect(r.raw.outputTokens).toBe(100)
    expect(r.raw.reasoningTokens).toBe(10)
    expect(r.raw.cacheReadInputTokens).toBe(200)
    expect(r.raw.cachedInputTokens).toBe(300)
    // Reasoning does NOT fold into output for claude or codex: both bill it
    // as part of output_tokens already, so adding it would double-count
    // (#1075). Providers that report reasoning as a separate bucket still get
    // the additive treatment - see tests/codex-pricing-1075.test.ts.
    expect(r.displayed.outputTokens).toBe(100)
    // cache read is the SUM of per-call max(anthropic, openai), not max of sums
    expect(r.displayed.cacheReadTokens).toBe(500)
    // attributed cost is preserved exactly
    expect(r.attributedCostUSD).toBeCloseTo(1.0)
  })

  it('returns null rates and zero component cost for an unpriced model', async () => {
    const rows = await aggregateAudit([makeProject([makeCall({ inputTokens: 1000 }, 0, 'definitely-not-a-real-model-zzz')])])
    expect(rows).toHaveLength(1)
    expect(rows[0]!.rates).toBeNull()
    expect(rows[0]!.cost.recomputedTotalUSD).toBe(0)
  })

  it('gives copilot supplementary accounting no call weight and no phantom reasoning output', async () => {
    // One served request recorded twice: the per-turn call carries the full output, the
    // paired store row carries that output's reasoning subset plus real input/cache tokens.
    const perTurn = makeCall({ inputTokens: 300, outputTokens: 500, cacheReadInputTokens: 1000 }, 1.0, 'claude-sonnet-4-5', 'copilot')
    const supplementary: ParsedApiCall = {
      ...makeCall({ inputTokens: 40, outputTokens: 0, reasoningTokens: 800, cacheReadInputTokens: 900 }, 0.5, 'claude-sonnet-4-5', 'copilot'),
      supplementaryAccounting: true,
    }
    const rows = await aggregateAudit([makeProject([perTurn, supplementary])])

    expect(rows).toHaveLength(1)
    const r = rows[0]!
    expect(r.calls).toBe(1)
    expect(r.displayed.outputTokens).toBe(500)
    // Raw stays untouched, and tokens/cost keep every call, supplementary included.
    expect(r.raw.reasoningTokens).toBe(800)
    expect(r.raw.inputTokens).toBe(340)
    expect(r.displayed.cacheReadTokens).toBe(1900)
    expect(r.attributedCostUSD).toBeCloseTo(1.5)
  })

  it('splits buckets by (provider, model)', async () => {
    const rows = await aggregateAudit([makeProject([
      makeCall({ inputTokens: 10 }, 0.1, 'model-a', 'claude'),
      makeCall({ inputTokens: 20 }, 0.2, 'model-b', 'claude'),
      makeCall({ inputTokens: 30 }, 0.3, 'model-a', 'codex'),
    ])])
    expect(rows).toHaveLength(3)
  })
})

describe('reference rates and missing prices', () => {
  it.each([
    ['gemini-pro-orchestrator-neon', 3, 15, 0.15, 3],
    ['gemini-flash-worker-agy', 1.5, 7.5, 0.075, 1.5],
    ['qwen4-35b-a3b-uncensored', 0.06, 0.36, 0.003, 0.075],
    ['qwen3.8-opencode', 0.5, 3, 0.1, 0.625],
    ['MODEL_CLAUDE_4_5_SONNET', 3, 15, 0.3, 3.75],
    ['MODEL_CLAUDE_4_5_SONNET_THINKING', 3, 15, 0.3, 3.75],
  ] as const)('quotes %s from separate token buckets', (model, input, output, read, write) => {
    expect(calculateCost(model, 1000, 2000, 3000, 4000, 0)).toBeCloseTo((input + output * 2 + write * 3 + read * 4) / 1000, 10)
  })

  it('counts estimated usage with no tariff but excludes included calls even in the same model row', async () => {
    const { aggregateModels } = await import('../src/models-report.js')
    const pending = ['copilot', 'kimicode'].map((provider, i) => ({
      ...makeCall({ inputTokens: 30 }, 0, i ? 'k28-agent-preview' : 'unknown', provider),
      costBasis: 'estimated' as const, isEstimated: true,
    }))
    const projects = [makeProject([...pending,
      { ...pending[0]!, billing: 'subscription' },
      { ...pending[1]!, costBasis: 'recorded' },
      { ...pending[0]!, model: 'gpt-5.4' },
      { ...pending[0]!, model: '<synthetic>' },
    ])]
    const audit = await aggregateAudit(projects)
    const rows = await aggregateModels(projects, { unpricedOnly: true, minCost: 0 })
    expect(audit.reduce((s, r) => s + (r.speedBreakdown?.standard?.unpricedCalls ?? 0), 0)).toEqual(2)
    expect(rows.map(r => [r.provider, r.calls]).sort()).toEqual([['copilot', 1], ['kimicode', 1]])
  })
})
