import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { readBigModelApiKey } from '../bigmodel-key'
import { fetchAntigravityCliQuota } from './antigravity-cli'
import { claudeConfigDir, fetchClaudeQuota } from './claude'
import { fetchCodexQuota } from './codex'
import { fetchCopilotQuota } from './copilot'
import { fetchGeminiQuota } from './gemini'
import { fetchGrokbotQuota, grokbotInstalled } from './grokbot'
import { fetchKimiQuota } from './kimi'
import { atomicWriteSecureFile, forgetKeychainRefusals, readSecureFile, sanitizeError } from './security'
import type { ProviderName, QuotaProvider } from './types'
import { fetchZcodeQuota } from './zcode'

export type { QuotaProvider, QuotaWindow } from './types'
export { sanitizeError } from './security'

type Blocked = Partial<Record<ProviderName, string>>
type FetchResult = { quota: QuotaProvider; retryAfterSeconds?: number }
type FetcherOptions = { signal: AbortSignal; allowKeychain: boolean }
type QuotaDeps = {
  claude: (options: FetcherOptions) => Promise<FetchResult>
  codex: (options: FetcherOptions) => Promise<FetchResult>
  gemini: (options: FetcherOptions) => Promise<FetchResult>
  copilot: (options: FetcherOptions) => Promise<FetchResult>
  antigravity: (options: FetcherOptions) => Promise<FetchResult>
  kimi: (options: FetcherOptions) => Promise<FetchResult>
  zcode: (options: FetcherOptions) => Promise<FetchResult>
  grokbot: (options: FetcherOptions) => Promise<FetchResult>
  grokbotInstalled: () => boolean
  statePath: string
  readFile: typeof readSecureFile
  writeFile: typeof atomicWriteSecureFile
  now: () => number
  refreshMs: number
}

const PROVIDERS: ProviderName[] = ['claude', 'codex', 'gemini', 'copilot', 'antigravity', 'kimi', 'zcode', 'grokbot']

const defaultDeps: QuotaDeps = {
  claude: options => fetchClaudeQuota({ ...options, configDir: claudeConfigDir() }),
  codex: fetchCodexQuota,
  gemini: fetchGeminiQuota,
  copilot: fetchCopilotQuota,
  antigravity: async ({ signal }) => ({ quota: await fetchAntigravityCliQuota(signal, true) }),
  kimi: fetchKimiQuota,
  zcode: options => fetchZcodeQuota({
    ...options,
    readBigModelApiKey: process.platform === 'darwin' ? readBigModelApiKey : undefined,
  }),
  grokbot: options => fetchGrokbotQuota({ signal: options.signal }),
  grokbotInstalled,
  statePath: path.join(os.homedir(), '.codeburn', 'quota-backoff.json'),
  readFile: readSecureFile,
  writeFile: atomicWriteSecureFile,
  now: Date.now,
  // Politeness floor: quota stays gentle regardless of the app refresh cadence.
  // A user-initiated force refresh still bypasses this (invalidate()).
  refreshMs: 5 * 60_000,
}

function unavailable(provider: ProviderName, connection: QuotaProvider['connection']): QuotaProvider {
  return { provider, connection, primary: null, details: [], planLabel: null, footerLines: [] }
}

/**
 * The Codex live gauge needs read-write access to the Codex CLI's own
 * `~/.codex/auth.json`, because refreshing the OAuth grant rotates the token
 * and writes it back. A store-distributed snap should not hold write access to
 * another vendor's credential file, so the snap's personal-files declaration
 * requests neither that file nor a Codex root, and the gauge is disabled here
 * to match. Codex usage and cost analytics are unaffected: those come from the
 * session rollouts under `~/.codex/sessions`, which the snap does read.
 */
function codexQuotaSupported(): boolean {
  return !process.env['SNAP']
}

export class QuotaService {
  private readonly deps: QuotaDeps
  private cache: { at: number; value: QuotaProvider[]; disabledKey: string } | null = null
  private flight: Promise<QuotaProvider[]> | null = null
  /** Whether `flight` was allowed to read the keychain, so a later call can tell
   *  whether that run can answer it. */
  private flightAllowKeychain = false
  /** The disabled-provider set `flight` was started for; a different set never joins it. */
  private flightDisabledKey = ''
  private generations: Record<ProviderName, number> = Object.fromEntries(PROVIDERS.map(p => [p, 0])) as Record<ProviderName, number>
  private controllers: Partial<Record<ProviderName, AbortController>> = {}

  constructor(deps: Partial<QuotaDeps> = {}) { this.deps = { ...defaultDeps, ...deps } }

  invalidate(provider?: ProviderName): void {
    const providers: ProviderName[] = provider ? [provider] : PROVIDERS
    for (const p of providers) {
      if (!PROVIDERS.includes(p)) continue
      this.generations[p] += 1
      this.controllers[p]?.abort()
      this.controllers[p] = undefined
    }
    this.cache = null
  }

  async getQuota(options: { force?: boolean; allowKeychain?: boolean; disabled?: string[] } = {}): Promise<QuotaProvider[]> {
    const allowKeychain = Boolean(options.allowKeychain)
    // IPC names are untrusted strings; only known providers may be skipped.
    const disabled = new Set((options.disabled ?? []).filter((p): p is ProviderName => PROVIDERS.includes(p as ProviderName)))
    // A provider switched back on is not in a cache built without it, and the
    // switch is no keychain consent, so a changed set re-reads unforced.
    const disabledKey = [...disabled].sort().join(',')
    if (!options.force && this.cache && this.cache.disabledKey === disabledKey && this.deps.now() - this.cache.at < this.deps.refreshMs) return this.cache.value
    // Join an in-flight run only when it can already answer this call. A
    // keychain-allowed call may not join a keychain-less poll, and must not
    // invalidate its way past one either: invalidate() aborts that poll, every
    // provider in it then fails its generation check and resolves
    // `disconnected`, so the click would repaint every card as logged out
    // without the keychain it asked for ever being read. A second forced click
    // on top of a forced run does join it — same answer, and no second macOS
    // keychain prompt.
    if (this.flight && this.flightDisabledKey === disabledKey && (!allowKeychain || this.flightAllowKeychain)) return this.flight
    if (options.force) this.invalidate()
    // A keychain-allowed run is the user acting again, so an earlier refusal may ask once more.
    if (allowKeychain) forgetKeychainRefusals()
    let flight: Promise<QuotaProvider[]>
    flight = this.fetchAll(allowKeychain, disabled)
      // Superseded: this run was aborted by the one that replaced it, so its
      // rows are abort artefacts rather than an answer. Hand the caller the
      // replacement instead of a card that falsely reads "not connected".
      .then(value => (this.flight !== flight && this.flight && this.flightDisabledKey === disabledKey) ? this.flight : value)
      .finally(() => { if (this.flight === flight) this.flight = null })
    this.flight = flight
    this.flightAllowKeychain = allowKeychain
    this.flightDisabledKey = disabledKey
    return flight
  }

  private async readBlocked(): Promise<Blocked> {
    try {
      const raw = await this.deps.readFile(this.deps.statePath, 16 * 1024)
      return raw ? JSON.parse(raw) as Blocked : {}
    } catch (error) {
      console.warn(`Quota backoff state unavailable: ${sanitizeError(error)}`)
      return {}
    }
  }

  private async writeBlocked(blocked: Blocked): Promise<void> {
    try { await this.deps.writeFile(this.deps.statePath, `${JSON.stringify(blocked, null, 2)}\n`) }
    catch (error) { console.warn(`Quota backoff state not saved: ${sanitizeError(error)}`) }
  }

  private async fetchAll(allowKeychain: boolean, disabled: Set<ProviderName>): Promise<QuotaProvider[]> {
    const startingGenerations = { ...this.generations }
    const prior = this.cache?.value ?? []
    const blocked = await this.readBlocked()
    const run = async (provider: ProviderName): Promise<QuotaProvider> => {
      const retainOnFailure = (next: QuotaProvider): QuotaProvider => {
        const previous = prior.find(item => item.provider === provider)
        // A keychain-less poll reporting `keychainUnchecked` is saying "I did not
        // look", which is never news: it must not overwrite what a forced check
        // established — neither a live connection nor the keychain-denied
        // guidance, which would otherwise be replaced by "Check now" one poll
        // after the user denied it, nor an expired login's reconnect prompt.
        if (!allowKeychain && next.connection === 'keychainUnchecked'
          && (previous?.connection === 'connected' || previous?.connection === 'accessDenied'
            || previous?.connection === 'terminalFailure')) return previous
        if (previous?.connection !== 'connected' || previous.source === 'antigravity-cli') return next
        // Keychain-only credentials are invisible to a background (keychain-less)
        // poll; keep showing the live connection rather than flapping to
        // disconnected. A forced refresh re-reads the keychain and reveals truth.
        if (!allowKeychain && (next.connection === 'disconnected' || next.connection === 'accessDenied')) return previous
        if (next.connection === 'transientFailure') return { ...previous, connection: 'transientFailure', rateLimited: next.rateLimited }
        return next
      }
      const until = blocked[provider] ? Date.parse(blocked[provider]!) : NaN
      if (Number.isFinite(until) && until > this.deps.now()) return retainOnFailure({ ...unavailable(provider, 'transientFailure'), rateLimited: true })
      const generation = this.generations[provider]
      const controller = new AbortController()
      this.controllers[provider] = controller
      const result = await this.deps[provider]({ signal: controller.signal, allowKeychain })
      if (generation !== this.generations[provider] || controller.signal.aborted) return unavailable(provider, 'disconnected')
      if (result.retryAfterSeconds !== undefined) {
        blocked[provider] = new Date(this.deps.now() + result.retryAfterSeconds * 1000).toISOString()
        await this.writeBlocked(blocked)
        if (this.controllers[provider] === controller) this.controllers[provider] = undefined
        return retainOnFailure({ ...result.quota, rateLimited: true })
      } else if (blocked[provider]) {
        delete blocked[provider]
        await this.writeBlocked(blocked)
      }
      if (this.controllers[provider] === controller) this.controllers[provider] = undefined
      return retainOnFailure(result.quota)
    }
    // Grok Bot is an optional desktop app rather than a signed-in account: with
    // the app absent there is no row to show, only someone else's Cursor
    // allowance under a Grok Bot label.
    const pollable = PROVIDERS.filter(provider => provider !== 'grokbot' || this.deps.grokbotInstalled())
    const value = await Promise.all(pollable.filter(provider => !disabled.has(provider)).map(provider =>
      provider === 'codex' && !codexQuotaSupported()
        ? Promise.resolve(unavailable('codex', 'disconnected'))
        : run(provider),
    ))
    if (PROVIDERS.every(p => startingGenerations[p] === this.generations[p])) {
      this.cache = { at: this.deps.now(), value, disabledKey: [...disabled].sort().join(',') }
    }
    return value
  }
}

export const quotaService = new QuotaService()
// Keychain reads can raise a one-time macOS permission dialog, so only attempt
// them on a user-initiated forced refresh (the Connect / Refresh affordance).
// Background polls skip the keychain and lean on retainOnFailure to hold a
// live connection steady between forced refreshes.
export const getQuota = (options: { force?: boolean; disabled?: string[] } = {}): Promise<QuotaProvider[]> =>
  quotaService.getQuota({ force: options.force, allowKeychain: Boolean(options.force), disabled: options.disabled })

function defaultMirrorsDir(): string {
  const override = process.env.CODEBURN_CACHE_DIR?.trim()
  if (override) return path.join(override, 'mirrors')
  const xdg = process.env.XDG_CACHE_HOME?.trim()
  if (xdg) return path.join(xdg, 'codeburn', 'mirrors')
  return path.join(os.homedir(), '.cache', 'codeburn', 'mirrors')
}

function readMirroredQuotaSnapshots(mirrorsDir: string): QuotaProvider[] {
  let entries: fs.Dirent[]
  try {
    entries = fs.readdirSync(mirrorsDir, { withFileTypes: true })
  } catch {
    return []
  }
  const results: QuotaProvider[] = []
  for (const entry of entries) {
    if (!entry.isDirectory()) continue
    const quotaPath = path.join(mirrorsDir, entry.name, 'quota.json')
    try {
      const raw = JSON.parse(fs.readFileSync(quotaPath, 'utf8')) as unknown
      const items = Array.isArray(raw)
        ? raw
        : (raw && typeof raw === 'object' && Array.isArray((raw as { quotas?: unknown }).quotas)
          ? (raw as { quotas: unknown[] }).quotas
          : [])
      for (const item of items) {
        if (!item || typeof item !== 'object') continue
        const rec = item as Partial<QuotaProvider> & { provider?: string }
        if (!rec.provider || !PROVIDERS.includes(rec.provider as ProviderName)) continue
        results.push({
          provider: rec.provider as ProviderName,
          connection: rec.connection ?? 'stale',
          primary: rec.primary ?? null,
          details: Array.isArray(rec.details) ? rec.details : [],
          planLabel: rec.planLabel ?? null,
          footerLines: Array.isArray(rec.footerLines) ? rec.footerLines : [],
          ...(rec.rateLimited !== undefined ? { rateLimited: rec.rateLimited } : {}),
          ...(rec.connectable !== undefined ? { connectable: rec.connectable } : {}),
          ...(rec.accountId ? { accountId: rec.accountId } : {}),
          ...(rec.accountLabel ? { accountLabel: rec.accountLabel } : {}),
          deviceId: rec.deviceId ?? entry.name,
          ...(Array.isArray(rec.deviceIds) ? { deviceIds: rec.deviceIds.filter((id: unknown): id is string => typeof id === 'string') } : {}),
          ...(rec.deviceName ? { deviceName: rec.deviceName } : {}),
          ...(rec.updatedAt ? { updatedAt: rec.updatedAt } : {}),
        })
      }
    } catch {
      // Skip unreadable or malformed mirror quota files cleanly
    }
  }
  return results
}

function parseTs(value: string | undefined): number {
  if (!value) return 0
  const parsed = Date.parse(value)
  return Number.isFinite(parsed) ? parsed : 0
}

/** Deduplicate multi-device quota rows by (provider, accountId), preferring
 *  the newest healthy ('connected') snapshot and falling back to stale. */
export function dedupeQuotaProviders(rows: readonly QuotaProvider[]): QuotaProvider[] {
  const groups = new Map<string, QuotaProvider[]>()
  for (const row of rows) {
    // An unknown account on one device is not evidence that it is the same
    // account as an unknown account on another device.
    const key = JSON.stringify([row.provider, row.accountId ? 'account' : 'device', row.accountId || row.deviceId || 'local'])
    const list = groups.get(key)
    if (list) list.push(row)
    else groups.set(key, [row])
  }
  const deduped: QuotaProvider[] = []
  for (const group of groups.values()) {
    const deviceIds = [...new Set(group.flatMap(row => [...(row.deviceIds ?? []), row.deviceId ?? 'local']))].sort()
    const add = (row: QuotaProvider) => deduped.push({ ...row, deviceIds })
    const healthy = group
      .filter(r => r.connection === 'connected')
      .sort((a, b) => parseTs(b.updatedAt) - parseTs(a.updatedAt))
    if (healthy.length > 0) {
      add(healthy[0]!)
      continue
    }
    const withData = group
      .filter(r => r.primary !== null)
      .sort((a, b) => parseTs(b.updatedAt) - parseTs(a.updatedAt))
    if (withData.length > 0) {
      const best = withData[0]!
      add(best.connection === 'transientFailure' ? { ...best, connection: 'stale' } : best)
      continue
    }
    const sorted = [...group].sort((a, b) => parseTs(b.updatedAt) - parseTs(a.updatedAt))
    add(sorted[0]!)
  }
  return deduped
}

export async function getMergedQuota(options: {
  force?: boolean
  disabled?: string[]
  mirrorsDir?: string
  remoteSnapshots?: QuotaProvider[]
  localFetcher?: (opts: { force?: boolean; disabled?: string[] }) => Promise<QuotaProvider[]>
} = {}): Promise<QuotaProvider[]> {
  let localRows = await (options.localFetcher ?? getQuota)({ force: options.force, disabled: options.disabled })
  let remoteRows = options.remoteSnapshots ?? readMirroredQuotaSnapshots(options.mirrorsDir ?? defaultMirrorsDir())
  try {
    const dir = path.join(os.homedir(), '.config', 'codeburn')
    const config = JSON.parse(fs.readFileSync(path.join(dir, 'config.json'), 'utf8')) as { antigravityFallbackAccount?: { id?: unknown; deviceIds?: unknown }; hubs?: Array<{ id: string; url: string }> }
    const rule = config.antigravityFallbackAccount
    if (rule && typeof rule.id === 'string' && /^antigravity-manual-[0-9a-f]{12}$/.test(rule.id) && Array.isArray(rule.deviceIds)) {
      const deviceIds: unknown[] = rule.deviceIds
      let localId: string | undefined
      try {
        const auth = JSON.parse(fs.readFileSync(path.join(dir, 'hub-auth.json'), 'utf8')) as { tokens?: Record<string, { url?: string; deviceId?: string }> }
        localId = config.hubs?.map(h => ({ hub: h, token: auth.tokens?.[h.id] })).find(({ hub, token }) => token?.deviceId && token.url?.replace(/\/+$/, '') === hub.url.replace(/\/+$/, ''))?.token?.deviceId
      } catch { /* no paired local device */ }
      const all = [...localRows, ...remoteRows]
      const project = (row: QuotaProvider, deviceId: string | undefined): QuotaProvider => {
        if (row.provider !== 'antigravity' || !deviceId || !deviceIds.includes(deviceId)) return row
        if (row.accountId && row.accountId !== `antigravity-unidentified-${deviceId}`) return row
        if (all.some(other => other.deviceId === deviceId && other.provider === 'antigravity' && /^antigravity-[0-9a-f]{12}$/.test(other.accountId ?? ''))) return row
        return { ...row, deviceId, accountId: rule.id as string, accountLabel: 'Antigravity' }
      }
      localRows = localRows.map(row => project(row, row.deviceId ?? localId))
      remoteRows = remoteRows.map(row => project(row, row.deviceId))
    }
  } catch { /* no valid opt-in config */ }
  if (remoteRows.length === 0) return localRows
  const disabled = new Set(options.disabled ?? [])
  const nowIso = new Date().toISOString()
  const stampedLocal = localRows.map(r => (r.updatedAt ? r : { ...r, updatedAt: nowIso }))
  const filteredRemote = remoteRows.filter(r => !disabled.has(r.provider))
  if (filteredRemote.length === 0) return localRows
  return dedupeQuotaProviders([...stampedLocal, ...filteredRemote])
}
