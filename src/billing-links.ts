import type { CodeburnConfig } from './config.js'
import { modelFamily } from './model-family.js'
import { modelRowKey } from './models.js'
import { assignUnattributedDayProvider, type DailyEntry, type DayStatsSlice } from './daily-cache.js'
import { behavioralCallWeight } from './behavioral-weight.js'
import { callBillableOutputTokens } from './session-output.js'
import { isPendingPrice } from './speed-usage.js'
import { dateKey } from './day-aggregator.js'
import type { AccountRef, ParsedApiCall, ProjectSummary, SessionSummary } from './types.js'

/** Explicit report-only bindings. Providers on calls remain the original tools. */
export type BillingLinks = {
  groupBy?: 'model'
  deviceIds: string[]
  rules: Array<{
    account: AccountRef
    tools: string[]
    modelPrefixes?: string[]
    channel?: BillingChannel
    /** Inclusive accounting days, in the same timezone as the report. */
    days?: { from: string; to: string }
  }>
}

/** Only these observations can cross the parser boundary. Never copy a URL or credentials. */
export type BillingChannel = 'openai-codex' | 'opencode-free' | 'local'

// Desktop usage reports group all devices by model unless account rules
// were explicitly configured. Never persist this view in the raw sync ledger.
export function reportBillingLinks(config: Pick<CodeburnConfig, 'billingLinks' | 'harnessAccountFallback'>): BillingLinks | undefined {
  if (hasBillingLinks(config.billingLinks)) return config.billingLinks
  return !config.harnessAccountFallback && process.env['CODEBURN_DESKTOP_REPORTS'] === '1'
    ? { groupBy: 'model', deviceIds: [], rules: [] }
    : undefined
}

export function hasBillingLinks(links?: BillingLinks): links is BillingLinks {
  return !!links && Array.isArray(links.deviceIds) && Array.isArray(links.rules) &&
    (links.groupBy === 'model' || (links.deviceIds.length > 0 && links.rules.length > 0))
}

function resolver(links: BillingLinks, aliases?: Record<string, string>) {
  const index = new Map<string, BillingLinks['rules']>()
  const names = new Map<string, AccountRef>()
  for (const rule of links.rules) {
    const a = rule?.account
    if (!a || typeof a.id !== 'string' || !a.id.trim() || !a.provider || !a.label ||
      !Array.isArray(rule.tools) || (!rule.channel && !rule.modelPrefixes?.length)) continue
    const account: AccountRef = { id: a.id, label: aliases?.[a.id] || a.label, provider: a.provider }
    names.set(a.id, account)
    for (const tool of rule.tools) {
      const rules = index.get(tool) ?? []
      rules.push({ ...rule, account })
      index.set(tool, rules)
    }
  }

  return (call: Pick<ParsedApiCall, 'provider' | 'model' | 'billingChannel'> & { timestamp?: string }, previous?: AccountRef, day?: string): AccountRef | undefined => {
    const rules = index.get(call.provider)
    if (rules) {
      const model = call.model.toLowerCase()
      for (const rule of rules) {
        if (rule.channel && call.billingChannel !== rule.channel) continue
        if (!rule.channel && (call.billingChannel === 'local' || call.billingChannel === 'opencode-free' || /[-:]free$/.test(model))) continue
        if (rule.modelPrefixes && (!Array.isArray(rule.modelPrefixes) ||
          !rule.modelPrefixes.some(prefix => typeof prefix === 'string' && !!prefix && model.startsWith(prefix.toLowerCase())))) continue
        if (rule.days) {
          const date = day ?? (call.timestamp ? dateKey(call.timestamp) : '')
          const { from, to } = rule.days
          if (![from, to, date].every(v => /^\d{4}-\d{2}-\d{2}$/.test(v)) || date < from || date > to) continue
        }
        if (previous?.id === rule.account.id && previous.plan) return { ...rule.account, plan: previous.plan }
        return rule.account
      }
    }
    if (previous?.id.startsWith('harness:')) return { id: 'unattributed', provider: call.provider, label: 'unattributed' }
    const known = previous && names.get(previous.id)
    return known ? (previous?.plan ? { ...known, plan: previous.plan } : known) : previous
  }
}

/** Read old daily-only usage conservatively. Mixed or partial model slices need
 * per-call evidence and are never assigned wholesale from the first model. */
export function linkBillingDays(days: DailyEntry[], device: string, links?: BillingLinks): DailyEntry[] {
  if (!hasBillingLinks(links) || links.groupBy === 'model' || !links.deviceIds.includes(device)) return days
  const resolve = resolver(links)
  return days.map(day => {
    let result = day
    for (const [provider, slice] of Object.entries(day.byAccount?.unattributed?.providers ?? {})) {
      const models = Object.entries(slice.models ?? {})
      if (!models.length) continue
      const id = resolve({ provider, model: models[0]![0] }, undefined, day.date)?.id
      if (!id || !models.every(([model]) => resolve({ provider, model }, undefined, day.date)?.id === id)) continue
      const covered = (['calls', 'cost', 'inputTokens', 'outputTokens', 'cacheReadTokens', 'cacheWriteTokens'] as const)
        .every(field => {
          const value = slice[field]
          const total = models.reduce((n, [, m]) => n + m[field], 0)
          return typeof value === 'number' && Number.isFinite(value) && Math.abs(total - value) <= (field === 'cost' ? 1e-8 : 0)
        })
      if (covered) result = assignUnattributedDayProvider(result, provider, id)
    }
    return result
  })
}

/** Apply after native attribution and before filtering. Never mutate a cached or synced record. */
export function linkBillingAccounts(
  projects: ProjectSummary[], links: BillingLinks, localId: string,
  aliases?: Record<string, string>,
): ProjectSummary[] {
  const families = new Map<string, AccountRef>()
  const family = (model: string) => {
    let ref = families.get(model)
    if (!ref) {
      ref = modelFamily(modelRowKey(model))
      families.set(model, ref)
    }
    return ref
  }
  const devices = new Set(links.deviceIds)
  const resolve = resolver(links, aliases)
  function projectSession(session: SessionSummary): SessionSummary {
    if (links.groupBy !== 'model' && !devices.has(session.device?.id ?? localId)) return session
    let changed = false
    let first: AccountRef | undefined
    const turns = session.turns.map(turn => {
      let edited = false
      const calls = turn.assistantCalls.map(call => {
        const previous = call.account ?? session.account
        const account = links.groupBy === 'model' ? family(call.model) : resolve(call, previous)
        if (!call.supplementaryAccounting) first ??= account
        if (!account || (account.id === previous?.id && account.label === previous.label && account.provider === previous.provider)) return call
        changed = edited = true
        return { ...call, account }
      })
      return edited ? { ...turn, assistantCalls: calls } : turn
    })
    if (!changed) return session
    // An unmodified call may have inherited the former session account.
    // Make that inheritance explicit before replacing the session label.
    const account = first ?? turns.find(t => t.assistantCalls.length)?.assistantCalls[0]?.account ?? session.account
    if (account?.id !== session.account?.id && session.account) {
      for (let i = 0; i < turns.length; i++) {
        const turn = turns[i]!
        if (turn.assistantCalls.some(c => !c.account)) {
          turns[i] = { ...turn, assistantCalls: turn.assistantCalls.map(c => c.account ? c : { ...c, account: session.account }) }
        }
      }
    }
    return { ...session, account, turns }
  }
  return projects.map(project => ({
    ...project, sessions: project.sessions.map(projectSession),
    ...(project.subagentAnchors ? { subagentAnchors: project.subagentAnchors.map(projectSession) } : {}),
  }))
}

export type UsageAmounts = { calls: number; tokens: number; costUSD: number; unpricedCalls?: number; dailyOnlyCalls?: number }
type ClientUsage = UsageAmounts & { source: 'code' | 'desktop' | 'unknown' }
export type ToolUsage = UsageAmounts & { provider: string; clients?: ClientUsage[] }
export type AccountUsage = AccountRef & UsageAmounts & { tools: ToolUsage[] }
export type AccountChoice = AccountRef & { tools: string[] }

/** Rows without a billing identity share one selectable bucket. The original tool
 * is still present on every contribution and the account's nested rows. */
export function billingId(id: string): string {
  return id.startsWith('harness:') ? 'unattributed' : id
}

export function accountCatalog(projects: ProjectSummary[], links: BillingLinks, aliases?: Record<string, string>) {
  const clients = new Map<string, Map<ClientUsage['source'], ClientUsage>>()
  const live = new Map<string, Map<string, number>>()
  const pending = new Map<string, Map<string, number>>()
  const refs = new Map<string, AccountRef>()
  for (const rule of links.groupBy === 'model' ? [] : links.rules) {
    const a = rule?.account
    if (a?.id) refs.set(a.id, { id: a.id, provider: a.provider, label: aliases?.[a.id] || a.label })
  }
  const add = (a?: AccountRef) => {
    if (!a?.id || a.id === 'unattributed' || a.id.startsWith('harness:')) return
    const prior = refs.get(a.id)
    if (!prior) refs.set(a.id, a)
    else if (!prior.plan && a.plan) refs.set(a.id, { ...prior, plan: a.plan })
  }
  for (const p of projects) for (const s of p.sessions) {
    add(s.account)
    for (const t of s.turns) for (const call of t.assistantCalls) {
      add(call.account)
      const id = billingId((call.account ?? s.account)?.id ?? 'unattributed')
      let calls = live.get(id)
      if (!calls) { calls = new Map(); live.set(id, calls) }
      const weight = behavioralCallWeight(call)
      calls.set(call.provider, (calls.get(call.provider) ?? 0) + weight)
      const unpaid = isPendingPrice(call)
      if (call.provider === 'claude') {
        const source = s.source?.kind === 'claude-config' ? 'code' :
          s.source?.kind === 'claude-desktop' || s.source?.kind === 'claude-desktop-ledger' ? 'desktop' : 'unknown'
        const buckets = clients.get(id) ?? new Map<ClientUsage['source'], ClientUsage>()
        const item = buckets.get(source) ?? { source, calls: 0, tokens: 0, costUSD: 0 }
        item.calls += weight
        item.tokens += call.usage.inputTokens + callBillableOutputTokens(call) + call.usage.cacheReadInputTokens + call.usage.cacheCreationInputTokens
        item.costUSD += call.costUSD
        if (unpaid) item.unpricedCalls = (item.unpricedCalls ?? 0) + weight
        buckets.set(source, item)
        clients.set(id, buckets)
      }
      if (!unpaid) continue
      const counts = pending.get(id) ?? new Map<string, number>()
      counts.set(call.provider, (counts.get(call.provider) ?? 0) + weight)
      pending.set(id, counts)
    }
  }
  return { refs, pending, clients, live }
}

export function accountUsageByTool(days: DailyEntry[], { refs, pending, clients, live }: ReturnType<typeof accountCatalog>, provider: string, excludeGateway: boolean): AccountUsage[] {
  const accounts = new Map<string, AccountUsage>()
  const add = (id: string, tool: string, calls: number, tokens: number, costUSD: number) => {
    if (!calls && !tokens && costUSD < 1e-9) return
    const ref = refs.get(id) ?? (id.startsWith('family:') ? modelFamily(decodeURIComponent(id.slice(7))) : { id, provider: id === 'unattributed' ? 'unknown' : tool, label: id })
    let account = accounts.get(id)
    if (!account) {
      account = { ...ref, calls: 0, tokens: 0, costUSD: 0, tools: [] }
      accounts.set(id, account)
    }
    let row = account.tools.find(t => t.provider === tool)
    if (!row) {
      row = { provider: tool, calls: 0, tokens: 0, costUSD: 0 }
      account.tools.push(row)
    }
    for (const item of [row, account]) {
      item.calls += calls
      item.tokens += tokens
      item.costUSD += costUSD
    }
  }
  const sumTokens = (s: DayStatsSlice) =>
    (s.inputTokens ?? 0) + (s.outputTokens ?? 0) + (s.cacheReadTokens ?? 0) + (s.cacheWriteTokens ?? 0)
  for (const day of days) for (const [tool, total] of Object.entries(day.providers)) {
    if ((provider !== 'all' && provider !== tool) || (excludeGateway && tool === 'vercel-gateway')) continue
    let calls = total.calls, tokens = sumTokens(total), cost = total.cost
    for (const [id, bucket] of Object.entries(day.byAccount ?? {})) {
      const slice = bucket.providers?.[tool]
      if (!slice) continue
      const n = sumTokens(slice)
      add(billingId(id), tool, slice.calls, n, slice.cost)
      calls -= slice.calls
      tokens -= n
      cost -= slice.cost
    }
    // Retain an unassigned historical remainder without guessing its owner.
    if (calls >= 0 && tokens >= 0 && cost > -1e-8) add('unattributed', tool, calls, tokens, Math.max(cost, 0))
  }
  const byCost = (a: UsageAmounts & { provider: string }, b: UsageAmounts & { provider: string }) => b.costUSD - a.costUSD || b.calls - a.calls || a.provider.localeCompare(b.provider)
  for (const row of accounts.values()) {
    row.tools.sort(byCost)
    for (const tool of row.tools) {
      if (tool.provider === 'claude' && clients.has(row.id)) {
        const parts = [...clients.get(row.id)!.values()]
        if (parts.some(p => p.source !== 'unknown') && parts.reduce((s, p) => s + p.calls, 0) === tool.calls &&
          parts.reduce((s, p) => s + p.tokens, 0) === tool.tokens &&
          Math.abs(parts.reduce((s, p) => s + p.costUSD, 0) - tool.costUSD) < 1e-8) {
          tool.clients = parts.sort((a, b) => b.costUSD - a.costUSD)
        }
      }
      const difference = tool.calls - (live.get(row.id)?.get(tool.provider) ?? 0)
      if (difference > 0) {
        tool.dailyOnlyCalls = difference
        row.dailyOnlyCalls = (row.dailyOnlyCalls ?? 0) + difference
      }
      const count = pending.get(row.id)?.get(tool.provider)
      if (!count) continue
      tool.unpricedCalls = count
      row.unpricedCalls = (row.unpricedCalls ?? 0) + count
    }
  }
  return [...accounts.values()].sort(byCost)
}
