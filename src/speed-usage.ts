import { behavioralCallWeight } from './behavioral-weight.js'
import { billableOutputTokens, calculateCost, emptyCostComponents, findUnpricedModels, getModelCosts, isExpectedFreeModel, pricingModelAt, type CostComponents } from './models.js'
import type { ParsedApiCall, Speed } from './types.js'

export type SpeedUsage = {
  calls: number
  tokens: number
  costUSD: number
  /** Omitted outside Fast. Null when the standard comparison is unavailable. */
  premiumUSD?: number | null
  unpricedCalls?: number
  unpricedTokens?: number
}

export type SpeedBreakdown = Partial<Record<Speed, SpeedUsage>>

export function isPendingPrice(call: ParsedApiCall): boolean {
  if (call.costUSD !== 0 || call.isLocalSavings || call.billing === 'subscription' || !call.model || call.model === '<synthetic>') return false
  // An estimated token count does not imply that a rate was available.
  if (call.costBasis === 'estimated') return findUnpricedModels([{ model: call.model, calls: 1, cost: 0 }]).length > 0
  return call.costBasis === 'unpriced' && !isExpectedFreeModel(call.model)
}

/** Recompute from normalized fields, never from a sum of multiple requests. */
export function quoteCall(call: ParsedApiCall, speed = call.speed, components?: CostComponents, discount = true): number {
  if (call.billingChannel === 'opencode-free' && call.costBasis === 'included' && call.costUSD === 0) return 0
  const u = call.usage
  return calculateCost(pricingModelAt(call.model, call.timestamp), u.inputTokens,
    billableOutputTokens(call.provider, u.outputTokens, u.reasoningTokens),
    u.cacheCreationInputTokens, Math.max(u.cacheReadInputTokens ?? 0, u.cachedInputTokens ?? 0),
    u.webSearchRequests, speed, call.cacheCreationOneHourTokens, call.provider, discount, undefined, components)
}

function addPremium(row: SpeedUsage, premium: number | null): void {
  if (row.premiumUSD === null || premium === null) row.premiumUSD = null
  else row.premiumUSD = (row.premiumUSD ?? 0) + premium
}

export function addSpeedUsage(breakdown: SpeedBreakdown, call: ParsedApiCall, audit?: CostComponents): void {
  const speed = call.speed === 'fast' || call.speed === 'flex' || call.speed === 'ultrafast' ? call.speed : 'standard'
  const row = breakdown[speed] ??= { calls: 0, tokens: 0, costUSD: 0 }
  const u = call.usage
  const calls = behavioralCallWeight(call)
  const tokens = (u.inputTokens ?? 0) + billableOutputTokens(call.provider, u.outputTokens ?? 0, u.reasoningTokens ?? 0)
    + Math.max(u.cacheReadInputTokens ?? 0, u.cachedInputTokens ?? 0) + (u.cacheCreationInputTokens ?? 0)
  row.calls += calls
  row.tokens += tokens
  row.costUSD += call.costUSD
  if (isPendingPrice(call)) {
    row.unpricedCalls = (row.unpricedCalls ?? 0) + calls
    row.unpricedTokens = (row.unpricedTokens ?? 0) + tokens
  }
  // Quote Fast and its standard baseline together at the original prompt
  // tier. A historical or invoiced charge may use different rates. Keep it,
  // but don't describe the pricing difference as a Fast surcharge.
  const comparable = speed === 'fast' && !call.isLocalSavings && call.billing !== 'subscription'
    && call.costBasis !== 'unpriced' && call.costBasis !== 'included' && call.costBasis !== 'recorded'
  const parts = audit ?? (comparable ? emptyCostComponents() : undefined)
  const before = parts?.fastPremium ?? 0
  const quote = parts && quoteCall(call, speed, parts)
  if (speed === 'fast') {
    const matched = comparable && quote != null && Math.abs(quote - call.costUSD) <= 1e-9
      && (quote > 0 || !!getModelCosts(pricingModelAt(call.model, call.timestamp)))
    addPremium(row, matched ? parts!.fastPremium - before : null)
  }
}

export function mergeSpeedUsage(target: SpeedBreakdown, source?: SpeedBreakdown): void {
  if (!source) return
  for (const speed of Object.keys(source) as Speed[]) {
    const part = source[speed]!
    const row = target[speed] ??= { calls: 0, tokens: 0, costUSD: 0 }
    row.calls += part.calls
    row.tokens += part.tokens
    row.costUSD += part.costUSD
    if (part.unpricedCalls) row.unpricedCalls = (row.unpricedCalls ?? 0) + part.unpricedCalls
    if (part.unpricedTokens) row.unpricedTokens = (row.unpricedTokens ?? 0) + part.unpricedTokens
    if (speed === 'fast') addPremium(row, part.premiumUSD ?? null)
  }
}

export function combinedSpeedUsage(rows: Iterable<{ speedBreakdown?: SpeedBreakdown }>): SpeedBreakdown | undefined {
  const result: SpeedBreakdown = {}
  for (const row of rows) mergeSpeedUsage(result, row.speedBreakdown)
  return Object.keys(result).length ? result : undefined
}
