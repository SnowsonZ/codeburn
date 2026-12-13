import type { CodeburnConfig } from './config.js'
import { readAccountLog } from './account-resolver.js'
import { assignUnattributedDayProvider, loadDailyCache, type DailyEntry } from './daily-cache.js'
import { inferSessionProvider } from './session-output.js'
import type { ProjectSummary, SessionSummary } from './types.js'
import type { MirrorStore } from './hub/mirror-store.js'

type Provider = 'codex' | 'zcode'
type Policy = { id: string; label: string; excludeDevices: string[] }
const sessionProvider = (session: SessionSummary): string => {
  const inferred = inferSessionProvider(session)
  return inferred === 'unknown' ? (session.account?.provider || inferred) : inferred
}

export class SingleAccountPolicy {
  private readonly policies = new Map<Provider, Policy>()
  private readonly conflicts = new Set<string>()

  constructor(config: CodeburnConfig) {
    for (const provider of ['codex', 'zcode'] as const) {
      const rule = config.singleAccountProviders?.[provider]
      if (!rule || typeof rule.id !== 'string' || !new RegExp(`^${provider}-[0-9a-f]{12}$`).test(rule.id)) continue
      this.policies.set(provider, { id: rule.id, label: config.accountAliases?.[rule.id]?.trim() || rule.id, excludeDevices: Array.isArray(rule.excludeDevices) ? rule.excludeDevices : [] })
    }
  }

  get enabled(): boolean { return this.policies.size > 0 }
  accounts(): Array<{ id: string; provider: string; label: string }> {
    return [...this.policies].map(([provider, rule]) => ({ id: rule.id, provider, label: rule.label }))
  }
  candidates(ids: string[]): string[] { return ids.filter(id => [...this.policies.values()].some(p => !p.excludeDevices.includes(id))) }
  observe(device: string, provider: string, id: string | undefined): void {
    const rule = this.policies.get(provider as Provider)
    if (!rule || !id || id === 'unattributed' || id === 'default' || id === `${provider}-unidentified-${device}`) return
    if (id !== rule.id) this.conflicts.add(`${device}\0${provider}`)
  }
  observeSession(session: SessionSummary): void {
    if (!session.device?.id) return
    const provider = sessionProvider(session)
    this.observe(session.device.id, provider, session.account?.id)
  }
  observeDays(device: string, days: DailyEntry[]): void {
    for (const day of days) for (const [id, slice] of Object.entries(day.byAccount ?? {})) {
      // Older named slices may lack a provider split. Treat them as potential
      // conflicts for each opted-in provider rather than guessing their origin.
      for (const provider of slice.providers ? Object.keys(slice.providers) : this.policies.keys()) this.observe(device, provider, id)
    }
  }
  account(device: string, provider: string): string | undefined {
    const rule = this.policies.get(provider as Provider)
    return rule && !rule.excludeDevices.includes(device) && !this.conflicts.has(`${device}\0${provider}`) ? rule.id : undefined
  }
  projectSession(session: SessionSummary, localId: string): SessionSummary {
    if (session.account?.id && session.account.id !== 'unattributed') return session
    const provider = sessionProvider(session)
    const id = this.account(session.device?.id ?? localId, provider)
    return id ? { ...session, account: { id, provider, label: this.policies.get(provider as Provider)?.label || id } } : session
  }
  projectSessions(projects: ProjectSummary[], localId: string): ProjectSummary[] {
    return projects.map(project => ({ ...project, sessions: project.sessions.map(session => this.projectSession(session, localId)) }))
  }
  projectDays(days: DailyEntry[], device: string): DailyEntry[] {
    return days.map(day => {
      let result = day
      for (const provider of ['codex', 'zcode'] as const) {
        const id = this.account(device, provider)
        if (id) result = assignUnattributedDayProvider(result, provider, id)
      }
      return result
    })
  }
}

/** Gather all available evidence before projecting; only eligible devices are scanned. */
export async function loadSingleAccountPolicy(config: CodeburnConfig, store: MirrorStore, localId: string, current: SessionSummary[] = [], preloadedSessions?: SessionSummary[]): Promise<SingleAccountPolicy> {
  const policy = new SingleAccountPolicy(config)
  if (!policy.enabled) return policy
  const [ids, meta, log] = await Promise.all([store.listDeviceIds(), store.readDevicesMeta(), readAccountLog()])
  const candidates = policy.candidates([...new Set([...ids, localId])])
  const remote = candidates.filter(id => ids.includes(id))
  const [sessions, quota, daily, localCache] = await Promise.all([
    preloadedSessions ? Promise.resolve(preloadedSessions.filter(s => s.device && remote.includes(s.device.id))) :
      typeof store.readSessionAccountEvidence === 'function' ? store.readSessionAccountEvidence(remote) : store.readSessions(remote),
    store.readQuotaSnapshots(remote),
    Promise.all(remote.map(async id => ({ id, days: await store.readDailyEntries(id) }))),
    candidates.includes(localId) ? loadDailyCache() : Promise.resolve(null),
  ])
  for (const session of sessions) {
    if (typeof session.device === 'string' && 'provider' in session && typeof session.provider === 'string' && typeof session.account === 'string') policy.observe(session.device, session.provider, session.account)
    else policy.observeSession(session as SessionSummary)
  }
  for (const session of current) policy.observeSession(session)
  for (const entry of log.entries) policy.observe(entry.deviceId, entry.provider, entry.accountId)
  for (const q of quota) policy.observe(q.deviceId, q.provider, q.accountId)
  for (const id of candidates) for (const account of meta.devices[id]?.accounts ?? []) policy.observe(id, account.provider, account.id)
  for (const item of daily) policy.observeDays(item.id, item.days)
  if (localCache) policy.observeDays(localId, localCache.days)
  for (const rule of [...(config.accountRules ?? []), ...(config.accountBackfillRules ?? [])]) {
    if (rule.deviceId) policy.observe(rule.deviceId, rule.provider, rule.id)
  }
  for (const [id, providers] of Object.entries(config.deviceDefaultAccounts ?? {})) {
    for (const [provider, account] of Object.entries(providers)) policy.observe(id, provider, account)
  }
  return policy
}
