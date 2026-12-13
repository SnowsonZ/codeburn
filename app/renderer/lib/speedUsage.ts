import type { SpeedBreakdown, SpeedMode, SpeedUsage } from './types'

export const MODES: readonly SpeedMode[] = ['standard', 'fast', 'flex', 'ultrafast']

export function hasPending(usage?: SpeedBreakdown): boolean {
  return !!usage && MODES.some(mode => !!(usage[mode]?.unpricedCalls || usage[mode]?.unpricedTokens))
}

export function modeTotals(usage: SpeedBreakdown): SpeedUsage {
  const total = { calls: 0, tokens: 0, costUSD: 0 }
  for (const mode of MODES) {
    const row = usage[mode]
    if (!row) continue
    total.calls += row.calls
    total.tokens += row.tokens
    total.costUSD += row.costUSD
  }
  return total
}

/** PR attribution divides every part of a request by the same fraction. */
export function addSpeedShare(target: SpeedBreakdown, source: SpeedBreakdown, fraction: number): void {
  for (const mode of MODES) {
    const part = source[mode]
    if (!part) continue
    const total = target[mode] ??= { calls: 0, tokens: 0, costUSD: 0 }
    total.calls += part.calls * fraction
    total.tokens += part.tokens * fraction
    total.costUSD += part.costUSD * fraction
    if (part.unpricedCalls) total.unpricedCalls = (total.unpricedCalls ?? 0) + part.unpricedCalls * fraction
    if (part.unpricedTokens) total.unpricedTokens = (total.unpricedTokens ?? 0) + part.unpricedTokens * fraction
    if (mode === 'fast') {
      total.premiumUSD = part.premiumUSD == null || total.premiumUSD === null
        ? null : (total.premiumUSD ?? 0) + part.premiumUSD * fraction
    }
  }
}
