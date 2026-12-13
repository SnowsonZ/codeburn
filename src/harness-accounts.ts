import { allProviderNames, providerDisplayName } from './providers/index.js'
import { assignUnattributedDayProvider, type DailyEntry } from './daily-cache.js'
import type { AccountRef, ProjectSummary } from './types.js'

/** Only recorded, recognized provider IDs qualify; never infer from a model. */
export function harnessAccount(provider: string | undefined): AccountRef | undefined {
  if (!provider || !allProviderNames().includes(provider)) return undefined
  return { id: `harness:${provider}`, provider, label: `${providerDisplayName(provider)}（工具）` }
}

export function projectHarnessSessions(projects: ProjectSummary[]): ProjectSummary[] {
  return projects.map(project => ({ ...project, sessions: project.sessions.map(session => {
    const unknown = (account: AccountRef | undefined) => !account?.id || account.id === 'unattributed' || account.id === `${account.provider}-unidentified-${session.device?.id}`
    const turns = session.turns.map(turn => ({ ...turn, assistantCalls: turn.assistantCalls.map(call => {
      const existing = call.account ?? session.account
      if (!unknown(existing)) return call
      const fallback = harnessAccount(call.provider)
      return fallback ? { ...call, account: fallback } : { ...call, account: existing ?? { id: 'unattributed', provider: 'unknown', label: 'unattributed' } }
    }) }))
    const calls = turns.flatMap(turn => turn.assistantCalls)
    const first = (calls.find(call => !call.supplementaryAccounting) ?? calls[0])?.account
    return { ...session, ...(unknown(session.account) && first ? { account: first } : {}), turns }
  }) }))
}

/** Move only a completely explained unknown slice; opaque legacy rows stay unknown. */
export function projectHarnessDays(days: DailyEntry[]): DailyEntry[] {
  const fields = ['calls', 'cost', 'inputTokens', 'outputTokens', 'cacheReadTokens', 'cacheWriteTokens'] as const
  return days.map(day => {
    const unknown = day.byAccount?.unattributed
    const slices = unknown?.providers
    if (!/^\d{4}-\d{2}-\d{2}$/.test(day.date) || !unknown || !slices || !Object.keys(slices).length) return day
    if (!fields.every(field => {
      const required = field === 'calls' || field === 'cost'
      const valid = (value: number | undefined) => value === undefined ? !required : typeof value === 'number' && Number.isFinite(value) && value >= 0
      return valid(unknown[field]) && Object.values(slices).every(slice => valid(slice[field])) && Math.abs(Object.values(slices).reduce((sum, slice) => sum + (slice[field] ?? 0), 0) - (unknown[field] ?? 0)) <= (field === 'cost' ? 1e-8 : 0)
    })) return day
    let result = day
    for (const provider of Object.keys(slices)) {
      const account = harnessAccount(provider)
      if (account) {
        const previous = result.byAccount?.[account.id], moved = result.byAccount?.unattributed?.providers?.[provider]
        const previousProvider = previous?.providers?.[provider]
        result = assignUnattributedDayProvider(result, provider, account.id)
        const target = result.byAccount?.[account.id]
        for (const field of ['inputTokens', 'outputTokens', 'cacheReadTokens', 'cacheWriteTokens'] as const) {
          if (target && previous?.[field] === undefined && moved?.[field] === undefined) delete target[field]
          if (target?.providers?.[provider] && previousProvider?.[field] === undefined && moved?.[field] === undefined) delete target.providers[provider]![field]
        }
      }
    }
    return result
  })
}
