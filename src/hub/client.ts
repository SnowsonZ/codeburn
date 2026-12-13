import { randomBytes, timingSafeEqual } from 'crypto'
import { chmod, mkdir, readFile, rename, unlink, writeFile } from 'fs/promises'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'http'
import type { AddressInfo } from 'net'
import { hostname } from 'os'
import { basename, dirname, join } from 'path'

import { antigravityFallbackId, applyAccounts, hasHermesBillingMappings, observeCodexAccount, recordZcodeObservation } from '../account-resolver.js'
import { getCodeburnCacheDir } from '../cache-dir.js'
import { readConfig, type CodeburnConfig, type HubConfig } from '../config.js'
import { assignAntigravityFallbackDay, applyDailyAccountRules, loadDailyCache, type DailyEntry } from '../daily-cache.js'
import { findingClass, findingUSD, scanAndDetect } from '../optimize.js'
import { parseAllSessions } from '../parser.js'
import { collectQuota, type QuotaReport } from '../quota/index.js'
import { inferSessionProvider } from '../session-output.js'
import { projectHermesAccountDays } from '../hermes-account-days.js'
import { fitWhyJson, resolveSessionWhy, type SessionWhy } from '../session-why.js'
import { loadOrCreateIdentity } from '../sharing/identity.js'
import { getSharingDir } from '../sharing/store.js'
import type { AccountRef, DateRange, DeviceRef } from '../types.js'
import { computeYield } from '../yield.js'
import { isPermittedHubUrl, readHubAuth, registeredDeviceId, type HubAuthStore } from './auth-store.js'
import { MirrorStore } from './mirror-store.js'
import {
  redactSensitiveText,
  sanitizeOutboundSession,
  sanitizeAccountRef,
  sanitizeDeviceRef,
  sanitizeProjectName,
  sanitizeWhyDiagnostics,
  sanitizeSyncPushRequest,
  type OptimizeFindingRecord,
  type QuotaSnapshotRecord,
  type SyncedSessionRecord,
  type SyncPullResponse,
  type SyncPushRequest,
  type YieldSessionRecord,
} from './types.js'

export type SyncState = {
  version: 1
  pushCursor?: string
  lastSyncAt?: string
  lastHubId?: string
  lastSyncError?: string
  hubCursors?: Record<string, string>
  hubCapabilities?: Record<string, boolean>
}

export type SyncOnceOptions = {
  force?: boolean
  urgent?: boolean
  /** Inclusive local calendar date for an explicit historical session backfill. */
  historyFrom?: string
  antigravityQuota?: unknown
  zcodeQuota?: unknown
  timeoutMs?: number
  signal?: AbortSignal
  callbackUrl?: string
  cwd?: string
  mirrorStore?: MirrorStore
  config?: CodeburnConfig
  authStore?: HubAuthStore
  statePath?: string
  device?: DeviceRef
  /** Optional pre-collected data (used by tests or Electron main process with live QuotaService). */
  sessions?: SyncedSessionRecord[]
  dailyEntries?: DailyEntry[]
  yieldRecords?: YieldSessionRecord[]
  optimizeFindings?: OptimizeFindingRecord[]
  quotaSnapshots?: QuotaSnapshotRecord[]
  /** When false, skip live provider quota collection during sync (default: true unless skipLocalScan). */
  includeQuota?: boolean
  /** Optional override for quota collection (used by tests to verify official collection path without live credentials). */
  collectQuotaFn?: (opts: { timeoutMs: number }) => Promise<QuotaReport>
  /** When true, skips local parseAllSessions/loadDailyCache/yield/optimize/quota if not provided. */
  skipLocalScan?: boolean
}

export type SyncOnceResult = {
  ok: boolean
  hubId?: string
  hubUrl?: string
  pushedSessions: number
  pushedYield?: number
  pushedOptimize?: number
  pushedQuota?: number
  pulledBundles: number
  cursor?: string
  error?: string
  skipped?: boolean
}

// Leave headroom below the Hub's 16 MiB request limit.
const MAX_PUSH_BYTES = 15 * 1024 * 1024

export function encodePushBatches(body: SyncPushRequest): string[] {
  const full = JSON.stringify(body)
  if (Buffer.byteLength(full) <= MAX_PUSH_BYTES) return [full]

  const { sessions, dailyEntries, yieldRecords, optimizeFindings, quotaSnapshots, ...base } = body
  const batches: string[] = []
  let current: SyncPushRequest = { ...base }
  let size = Buffer.byteLength(JSON.stringify(current))
  const flush = () => {
    batches.push(JSON.stringify(current))
    current = { ...base }
    size = Buffer.byteLength(JSON.stringify(current))
  }
  if (size > MAX_PUSH_BYTES) throw new Error('sync_push_metadata_too_large')

  // Replacement sets must remain whole: each is written as a complete snapshot.
  for (const [key, value] of [['optimizeFindings', optimizeFindings], ['quotaSnapshots', quotaSnapshots]] as const) {
    if (!value) continue
    const extra = Buffer.byteLength(JSON.stringify(key)) + 1 + Buffer.byteLength(JSON.stringify(value)) + 1
    if (size + extra > MAX_PUSH_BYTES) flush()
    if (size + extra > MAX_PUSH_BYTES) throw new Error(`sync_push_${key}_too_large`)
    Object.assign(current, { [key]: value })
    size += extra
  }
  for (const [key, values] of [['sessions', sessions], ['dailyEntries', dailyEntries], ['yieldRecords', yieldRecords]] as const) {
    if (!values) continue
    for (const value of values) {
      const itemSize = Buffer.byteLength(JSON.stringify(value))
      let array = current[key] as unknown[] | undefined
      let extra = itemSize + (array ? 1 : Buffer.byteLength(JSON.stringify(key)) + 4)
      if (size + extra > MAX_PUSH_BYTES) {
        flush()
        array = undefined
        extra = itemSize + Buffer.byteLength(JSON.stringify(key)) + 4
      }
      if (size + extra > MAX_PUSH_BYTES) throw new Error(`sync_push_${key}_item_too_large`)
      if (!array) Object.assign(current, { [key]: (array = []) })
      array.push(value)
      size += extra
    }
  }
  flush()
  return batches
}

export function defaultSyncStatePath(): string {
  return join(getCodeburnCacheDir(), 'mirrors', 'sync-state.json')
}

export async function readSyncState(filePath = defaultSyncStatePath()): Promise<SyncState> {
  try {
    const parsed = JSON.parse(await readFile(filePath, 'utf-8')) as Partial<SyncState>
    if (parsed?.version === 1) return parsed as SyncState
  } catch {
    /* ignore */
  }
  return { version: 1 }
}

async function writeSyncState(state: SyncState, filePath = defaultSyncStatePath()): Promise<void> {
  await mkdir(dirname(filePath), { recursive: true, mode: 0o700 })
  const tmp = `${filePath}.${randomBytes(8).toString('hex')}.tmp`
  await writeFile(tmp, JSON.stringify(state, null, 2) + '\n', { mode: 0o600 })
  await chmod(tmp, 0o600).catch(() => {})
  try {
    await rename(tmp, filePath)
  } catch (err) {
    await unlink(tmp).catch(() => {})
    throw err
  }
}

export async function resolveLocalDeviceRef(config?: CodeburnConfig): Promise<DeviceRef> {
  const cfg = config ?? (await readConfig())
  const identity = await loadOrCreateIdentity(getSharingDir())
  const auth = await readHubAuth()
  return {
    id: registeredDeviceId(cfg, auth) ?? identity.fingerprint.slice(0, 12),
    name: cfg.deviceName?.trim() || identity.name || hostname(),
  }
}

function resolveHubToken(hub: HubConfig, auth: HubAuthStore): HubAuthStore["tokens"][string] | null {
  if (!isPermittedHubUrl(hub.url)) return null
  const direct = auth.tokens[hub.id]
  if (direct?.syncToken && direct.url.replace(/\/+$/, '') === hub.url.replace(/\/+$/, '')) return direct
  const byUrl = Object.values(auth.tokens).find(t => t.url.replace(/\/+$/, '') === hub.url.replace(/\/+$/, ''))
  return byUrl?.syncToken ? byUrl : null
}

function combineSignals(timeoutMs: number, external?: AbortSignal): AbortSignal {
  const timeoutSignal = AbortSignal.timeout(timeoutMs)
  if (!external) return timeoutSignal
  if (typeof AbortSignal.any === 'function') {
    return AbortSignal.any([timeoutSignal, external])
  }
  const controller = new AbortController()
  const onAbort = () => controller.abort(external.reason ?? timeoutSignal.reason)
  if (external.aborted || timeoutSignal.aborted) {
    onAbort()
  } else {
    external.addEventListener('abort', onAbort, { once: true })
    timeoutSignal.addEventListener('abort', onAbort, { once: true })
  }
  return controller.signal
}

function quotaReportToSnapshots(
  report: QuotaReport,
  device: DeviceRef,
  nowIso: string,
  accountByProvider: Map<string, AccountRef>,
): QuotaSnapshotRecord[] {
  const snapshots: QuotaSnapshotRecord[] = []
  for (const row of report.providers) {
    if (!row.available && row.windows.length === 0 && !row.error) continue
    const acct = accountByProvider.get(row.id)
    const accountId = acct?.id ?? `${row.id}-unidentified-${device.id}`
    const accountLabel = acct?.label ?? (row.plan ? `${row.name} (${row.plan})` : row.name)
    const details = row.windows.map(w => ({
      label: w.label,
      percent: w.usedPct / 100,
      resetsAt: w.resetsAt ?? null,
    }))
    snapshots.push({
      provider: row.id,
      accountId,
      accountLabel,
      deviceId: device.id,
      deviceName: device.name,
      connection: row.available ? 'connected' : (row.error ? 'transientFailure' : 'stale'),
      percentUnit: 'fraction',
      primary: details[0] ?? null,
      details,
      planLabel: row.plan ?? acct?.plan ?? null,
      ...(row.error ? { footerLines: [row.error] } : {}),
      ...(row.available ? {} : { stale: true }),
      updatedAt: nowIso,
    })
  }
  return snapshots
}

async function collectLocalPushData(
  device: DeviceRef,
  config: CodeburnConfig,
  sinceCursor: string | undefined,
  opts: SyncOnceOptions,
  nowIso: string,
  hasPreviousSync: boolean,
): Promise<{
  sessions: SyncedSessionRecord[]
  dailyEntries: DailyEntry[]
  yieldRecords?: YieldSessionRecord[]
  optimizeFindings?: OptimizeFindingRecord[]
  quotaSnapshots?: QuotaSnapshotRecord[]
  accounts: AccountRef[]
  legacyDailyDates?: Set<string>
}> {
  // Explicit source-date rules are read projections, never mirror data.
  const syncConfig = config.accountBackfillRules?.some(rule => rule.dailyDate)
    ? { ...config, accountBackfillRules: config.accountBackfillRules.filter(rule => !rule.dailyDate) }
    : config
  let sessions: SyncedSessionRecord[] = opts.sessions ?? []
  let dailyEntries: DailyEntry[] = opts.dailyEntries ?? []
  let yieldRecords: YieldSessionRecord[] | undefined = opts.yieldRecords
  let optimizeFindings: OptimizeFindingRecord[] | undefined = opts.optimizeFindings
  let quotaSnapshots: QuotaSnapshotRecord[] | undefined = opts.quotaSnapshots
  let legacyDailyDates: Set<string> | undefined

  const now = new Date(nowIso)
  const start = opts.historyFrom
    ? new Date(`${opts.historyFrom}T00:00:00`)
    : sinceCursor
    ? new Date(Math.max(0, Date.parse(sinceCursor) - 24 * 60 * 60 * 1000))
    : new Date(now.getFullYear(), now.getMonth(), now.getDate() - 90)
  const range: DateRange = { start, end: now }

  let attributedProjects: Awaited<ReturnType<typeof applyAccounts>> | null = null
  const pathLabel = (path: unknown): string => typeof path === 'string' && /^(?:\/|[A-Za-z]:[\\/]|\\\\)/.test(path) ? sanitizeProjectName(basename(path.replace(/\\/g, '/'))) : 'unknown'
  const sessionMetaById = new Map<string, { provider: string; date: string; accountId?: string; project?: string }>()

  if (!opts.skipLocalScan && opts.sessions === undefined) {
    const parsed = await parseAllSessions(range, 'all')
    attributedProjects = await applyAccounts(parsed, { deviceId: device.id, deviceName: device.name, config: syncConfig })
    const sinceMs = sinceCursor ? Date.parse(sinceCursor) : NaN
    const allAttributedSessions = attributedProjects.flatMap(p => p.sessions)
    for (const s of allAttributedSessions) {
      sessionMetaById.set(s.sessionId, {
        provider: inferSessionProvider(s),
        date: (s.firstTimestamp || nowIso).slice(0, 10),
        accountId: s.account?.id,
        project: pathLabel(s.workingDirectory),
      })
    }
    sessions = allAttributedSessions
      .filter(s => {
        if (Number.isNaN(sinceMs)) return true
        const lastMs = Date.parse(s.lastTimestamp || s.firstTimestamp)
        return Number.isNaN(lastMs) || lastMs >= sinceMs - 60_000
      })
      .map(s => sanitizeOutboundSession({ ...s, project: sessionMetaById.get(s.sessionId)?.project ?? "unknown", device, updatedAt: s.lastTimestamp || nowIso }))
  } else {
    sessions = sessions.map(s => {
      sessionMetaById.set(s.sessionId, {
        provider: inferSessionProvider(s),
        date: (s.firstTimestamp || nowIso).slice(0, 10),
        accountId: s.account?.id,
        project: pathLabel(s.workingDirectory),
      })
      return sanitizeOutboundSession({ ...s, project: sessionMetaById.get(s.sessionId)?.project ?? "unknown", device: s.device ?? device })
    })
  }

  if (!opts.skipLocalScan && opts.dailyEntries === undefined) {
    const cache = await loadDailyCache().catch(() => null)
    const mapsHermes = hasHermesBillingMappings(config)
    const history = cache && !opts.urgent && mapsHermes
      ? await projectHermesAccountDays(cache.days, syncConfig, device.id, device.name).catch(() => cache.days)
      : cache?.days ?? []
    const antigravity = antigravityFallbackId(config, device.id)
    const fallback = antigravity ? history.map(day => assignAntigravityFallbackDay(day, antigravity)) : history
    // An urgent push must not overwrite previously reconciled historical rows
    // with the raw cache while skipping the potentially slower source scan.
    const reconciledDates = new Set(history.flatMap((day, index) => cache && day !== cache.days[index] ? [day.date] : []))
    legacyDailyDates = new Set(fallback.filter(day => !mapsHermes || (Object.keys(day.providers).length === 0 ? !hasPreviousSync && !opts.urgent : !Object.hasOwn(day.providers, 'hermes') || (!opts.urgent && (!hasPreviousSync || reconciledDates.has(day.date))))).map(day => day.date))
    dailyEntries = cache ? applyDailyAccountRules(fallback, syncConfig.accountBackfillRules ?? [], device.id, cache.tzKey) : []
  }

  // Local daily caches can predate provenance-aware labels. Only a recorded path
  // can establish a project name; never send legacy pathless labels as text.
  const cleanDailyProjects = (value: unknown): void => {
    if (!value || typeof value !== 'object') return
    const record = value as Record<string, unknown>
    if (record.projects && typeof record.projects === 'object') {
      const projects: Record<string, unknown> = {}
      for (const [key, item] of Object.entries(record.projects as Record<string, unknown>)) {
        if (!item || typeof item !== 'object') continue
        const fields = item as Record<string, unknown>
        const path = typeof fields.path === 'string' && fields.path ? fields.path : key.includes('\u0000') ? key.slice(key.indexOf('\u0000') + 1) : ''
        const label = pathLabel(path)
        const prior = projects[label] as Record<string, number> | undefined
        if (prior) {
          for (const field of ['cost', 'calls', 'savingsUSD', 'sessions']) prior[field] = (prior[field] || 0) + (Number(fields[field]) || 0)
        } else projects[label] = { ...fields, path: undefined }
      }
      record.projects = projects
    }
    for (const [key, child] of Object.entries(record)) {
      if (key !== 'projects' && child && typeof child === 'object') {
        if (Array.isArray(child)) child.forEach(cleanDailyProjects)
        else cleanDailyProjects(child)
      }
    }
  }
  dailyEntries = structuredClone(dailyEntries)
  dailyEntries.forEach(cleanDailyProjects)

  // Collect Yield records from official computeYield when not explicitly provided
  if (!opts.skipLocalScan && !opts.urgent && !opts.historyFrom && yieldRecords === undefined && !opts.signal?.aborted) {
    const yieldSummary = await computeYield(
      range,
      opts.cwd ?? process.cwd(),
      'all',
      undefined,
      undefined,
      { devices: ['local'], localDevice: device },
    ).catch(() => null)
    if (yieldSummary && yieldSummary.details.length > 0) {
      yieldRecords = yieldSummary.details.map(d => {
        const meta = sessionMetaById.get(d.sessionId)
        return {
          sessionId: d.sessionId,
          deviceId: device.id,
          provider: meta?.provider ?? d.account?.provider ?? 'claude',
          ...(d.account?.id || meta?.accountId ? { accountId: d.account?.id ?? meta?.accountId } : {}),
          project: meta?.project ?? "unknown",
          date: meta?.date ?? nowIso.slice(0, 10),
          costUSD: d.cost,
          commits: d.commitCount,
          reverted: d.category === 'reverted',
          abandoned: d.category === 'abandoned',
          updatedAt: nowIso,
        }
      })
    }
  }

  // Collect Optimize findings from official scanAndDetect when not explicitly provided
  if (!opts.skipLocalScan && !opts.urgent && !opts.historyFrom && optimizeFindings === undefined && attributedProjects && attributedProjects.length > 0 && !opts.signal?.aborted) {
    const optResult = await scanAndDetect(attributedProjects, range, 'all').catch(() => null)
    if (optResult) {
      optimizeFindings = optResult.findings.map(f => {
        const cls = findingClass(f)
        const savingsUSD = findingUSD(f, optResult.costRate)
        return {
          id: f.id,
          kind: cls === 'fix' ? 'fix' : 'waste',
          title: f.title,
          summary: f.explanation,
          ...(savingsUSD > 0 ? { savingsUSD } : {}),
          device,
          local: false,
          computedAt: nowIso,
        }
      })
    }
  }

  // Build provider -> account lookup for quota attribution
  const accountByProvider = new Map<string, AccountRef>()
  if (!opts.skipLocalScan && !opts.urgent && !opts.historyFrom && opts.includeQuota !== false) {
    const codex = await observeCodexAccount()
    for (const [provider, account] of [['codex', codex]] as const) {
      if (account) accountByProvider.set(provider, { id: account.accountId, provider, label: account.label, ...('plan' in account && account.plan ? { plan: account.plan } : {}) })
    }
  }

  // Collect Quota snapshots from official collectQuota when not explicitly provided
  if (!opts.skipLocalScan && !opts.urgent && !opts.historyFrom && opts.includeQuota !== false && quotaSnapshots === undefined && !opts.signal?.aborted) {
    const quotaTimeoutMs = Math.min(opts.timeoutMs ?? 8000, 3000)
    const quotaCollector = opts.collectQuotaFn ?? ((qOpts: { timeoutMs: number }) => collectQuota(qOpts))
    const report = await quotaCollector({ timeoutMs: quotaTimeoutMs }).catch(() => null)
    if (report) {
      const converted = quotaReportToSnapshots(report, device, nowIso, accountByProvider)
      if (converted.length > 0) quotaSnapshots = converted
    }
  }

  // Electron samples agy independently, so a slow provider never blocks sync.
  // Accept only its bounded, numeric quota windows; no credentials cross this seam.
  const agy = opts.antigravityQuota && typeof opts.antigravityQuota === 'object'
    ? opts.antigravityQuota as { windows?: unknown; updatedAt?: unknown } : null
  if (!opts.urgent && agy && Array.isArray(agy.windows) && agy.windows.length > 0 && agy.windows.length <= 24 &&
      typeof agy.updatedAt === 'string' && Number.isFinite(Date.parse(agy.updatedAt))) {
    const details = agy.windows.map((value: unknown) => {
      if (!value || typeof value !== 'object') return null
      const row = value as { label?: unknown; percent?: unknown; resetsAt?: unknown }
      if (typeof row.label !== 'string' || !row.label || row.label.length > 120 ||
          typeof row.percent !== 'number' || !Number.isFinite(row.percent) || row.percent < 0 || row.percent > 1 ||
          (row.resetsAt !== null && (typeof row.resetsAt !== 'string' || !Number.isFinite(Date.parse(row.resetsAt))))) return null
      return { label: row.label, percent: row.percent, resetsAt: row.resetsAt as string | null }
    })
    if (details.every((row): row is NonNullable<typeof row> => row !== null)) {
      const stale = Date.now() - Date.parse(agy.updatedAt) > 10 * 60_000
      const verified = quotaSnapshots?.find(q => q.provider === 'antigravity' && /^antigravity-[0-9a-f]{12}$/.test(q.accountId))
      const fallback = antigravityFallbackId(config, device.id)
      const accountId = verified?.accountId ?? fallback ?? `antigravity-unidentified-${device.id}`
      quotaSnapshots = [...(quotaSnapshots ?? []).filter(row => row.provider !== 'antigravity'), {
        provider: 'antigravity', accountId, accountLabel: verified?.accountLabel ?? 'Antigravity',
        deviceId: device.id, deviceName: device.name, connection: stale ? 'stale' : 'connected', primary: details[0]!, details,
        ...(stale ? { stale: true } : {}), planLabel: null, source: 'antigravity-cli', percentUnit: 'fraction', updatedAt: agy.updatedAt,
      }]
    }
  }

  // Only the desktop reader's derived hash from a successful BigModel response can establish identity.
  const zcode = opts.zcodeQuota && typeof opts.zcodeQuota === 'object'
    ? opts.zcodeQuota as { windows?: unknown; updatedAt?: unknown; accountId?: unknown } : null
  if (!opts.urgent && zcode && Array.isArray(zcode.windows) && zcode.windows.length > 0 && zcode.windows.length <= 2 &&
      typeof zcode.updatedAt === 'string' && Number.isFinite(Date.parse(zcode.updatedAt))) {
    const details = zcode.windows.map((value: unknown) => {
      if (!value || typeof value !== 'object') return null
      const row = value as { label?: unknown; percent?: unknown; resetsAt?: unknown }
      if ((row.label !== '5-hour' && row.label !== 'Weekly') ||
          typeof row.percent !== 'number' || !Number.isFinite(row.percent) || row.percent < 0 || row.percent > 1 ||
          (row.resetsAt !== null && (typeof row.resetsAt !== 'string' || !Number.isFinite(Date.parse(row.resetsAt))))) return null
      return { label: row.label, percent: row.percent, resetsAt: row.resetsAt === null ? null : new Date(row.resetsAt as string).toISOString() }
    })
    if (details.every((row): row is NonNullable<typeof row> => row !== null) && new Set(details.map(row => row.label)).size === details.length) {
      const stale = Date.now() - Date.parse(zcode.updatedAt) > 10 * 60_000
      const accountId = typeof zcode.accountId === 'string' && /^zcode-[0-9a-f]{12}$/.test(zcode.accountId)
        && Date.parse(zcode.updatedAt) <= Date.now() && !stale ? zcode.accountId : undefined
      if (accountId) await recordZcodeObservation(device.id, accountId, new Date(zcode.updatedAt).toISOString()).catch(() => {})
      quotaSnapshots = [...(quotaSnapshots ?? []).filter(row => row.provider !== 'zcode'), {
        provider: 'zcode', accountId: accountId ?? `zcode-unidentified-${device.id}`, accountLabel: accountId ? accountId.slice(0, 12) : 'ZCode',
        deviceId: device.id, deviceName: device.name, connection: stale ? 'stale' : 'connected', primary: details[0]!, details,
        ...(stale ? { stale: true } : {}), planLabel: null, percentUnit: 'fraction', updatedAt: new Date(zcode.updatedAt).toISOString(),
      }]
    }
  }

  const accountMap = new Map<string, AccountRef>()
  for (const s of sessions) {
    if (s.account && s.account.id && s.account.id !== 'unattributed') {
      accountMap.set(`${s.account.provider}\u0000${s.account.id}`, s.account)
    }
    for (const turn of s.turns) for (const call of turn.assistantCalls) {
      if (call.account && call.account.id !== 'unattributed') accountMap.set(`${call.account.provider}\u0000${call.account.id}`, call.account)
    }
  }
  for (const q of quotaSnapshots ?? []) {
    if (q.accountId && q.accountId !== 'unattributed' && q.accountId !== `${q.provider}-unidentified-${device.id}`) {
      accountMap.set(`${q.provider}\u0000${q.accountId}`, {
        id: q.accountId,
        provider: q.provider,
        label: q.accountLabel || q.accountId,
        ...(q.planLabel ? { plan: q.planLabel } : {}),
      })
    }
  }

  if (yieldRecords) yieldRecords = yieldRecords.map(row => ({ ...row, project: sessionMetaById.get(row.sessionId)?.project ?? 'unknown' }))
  if (optimizeFindings) optimizeFindings = optimizeFindings.map(row => ({ ...row, ...(row.project ? { project: row.sessionId ? sessionMetaById.get(row.sessionId)?.project ?? 'unknown' : 'unknown' } : {}) }))

  return {
    sessions,
    dailyEntries,
    ...(yieldRecords ? { yieldRecords } : {}),
    ...(optimizeFindings ? { optimizeFindings } : {}),
    ...(quotaSnapshots ? { quotaSnapshots } : {}),
    accounts: [...accountMap.values()],
    ...(legacyDailyDates ? { legacyDailyDates } : {}),
  }
}

/**
 * Perform one incremental Push + Pull sync cycle against configured `hubs[]` (with failover).
 * Never throws uncaught network errors; ordinary sync records `lastSyncError` and degrades gracefully offline.
 */
export async function syncOnce(opts: SyncOnceOptions = {}): Promise<SyncOnceResult> {
  if (opts.historyFrom !== undefined) {
    const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(opts.historyFrom)
    const date = match ? new Date(`${opts.historyFrom}T00:00:00`) : new Date(NaN)
    if (!match || !Number.isFinite(date.getTime()) || date.getFullYear() !== Number(match[1]) || date.getMonth() + 1 !== Number(match[2]) || date.getDate() !== Number(match[3]) || date.getTime() > Date.now() || opts.urgent) {
      return { ok: false, pushedSessions: 0, pulledBundles: 0, error: 'invalid_history_from' }
    }
  }
  const statePath = opts.statePath ?? defaultSyncStatePath()
  const store = opts.mirrorStore ?? new MirrorStore()
  const config = opts.config ?? (await readConfig())
  const hubs = config.hubs ?? []
  if (hubs.length === 0) {
    return { ok: true, skipped: true, pushedSessions: 0, pulledBundles: 0 }
  }

  if (opts.signal?.aborted) {
    return { ok: false, pushedSessions: 0, pulledBundles: 0, error: 'sync_aborted' }
  }

  const auth = opts.authStore ?? (await readHubAuth())
  const state = await readSyncState(statePath)
  const device = opts.device ?? (await resolveLocalDeviceRef(config))
  const hubCursors = state.hubCursors ?? (state.lastHubId && state.pushCursor ? { [state.lastHubId]: state.pushCursor } : {})
  const timeoutMs = opts.timeoutMs ?? (opts.historyFrom ? 45_000 : 8_000)
  const nowIso = new Date().toISOString()

  let lastError = 'no_reachable_hub'
  for (const hub of hubs) {
    if (opts.signal?.aborted) {
      lastError = 'sync_aborted'
      break
    }
    const token = resolveHubToken(hub, auth)
    if (!token) {
      lastError = `missing_token_for_hub:${hub.id}`
      continue
    }
    const hubDevice = { ...device, id: token.deviceId }
    const baseUrl = hub.url.replace(/\/+$/, '')
    let supportsMerge = false
    let capabilityKnown = false
    const capabilityAbort = new AbortController()
    const capabilityTimer = setTimeout(() => capabilityAbort.abort(), Math.min(timeoutMs, 500))
    try {
      const response = await fetch(`${baseUrl}/api/v1/sync/capabilities`, {
        headers: { Authorization: `Bearer ${token.syncToken}` },
        signal: opts.signal && typeof AbortSignal.any === 'function' ? AbortSignal.any([capabilityAbort.signal, opts.signal]) : capabilityAbort.signal, redirect: 'error',
      })
      if (response.status === 404 || response.status === 405) capabilityKnown = true
      if (response.ok) {
        const capability = await response.json() as { dailyHermesMerge?: unknown; callAccounts?: unknown }
        supportsMerge = capability.dailyHermesMerge === true && capability.callAccounts === true
        capabilityKnown = true
      }
    } catch { /* Older or unreachable Hubs use the conservative path. */ } finally { clearTimeout(capabilityTimer) }
    const sinceCursor = opts.force || opts.historyFrom ? undefined : hubCursors[hub.id]

    let localData: Awaited<ReturnType<typeof collectLocalPushData>>
    try {
      const scanOpts = opts.historyFrom ? { ...opts, urgent: false, dailyEntries: undefined, yieldRecords: undefined, optimizeFindings: undefined, quotaSnapshots: undefined, antigravityQuota: undefined, zcodeQuota: undefined, includeQuota: false } : opts
      localData = await collectLocalPushData(hubDevice, config, sinceCursor, scanOpts, nowIso, !!hubCursors[hub.id])
    } catch (err) {
      const message = redactSensitiveText(err instanceof Error ? err.message : String(err), 200)
      if (!opts.historyFrom) await writeSyncState({ ...state, lastSyncError: message }, statePath).catch(() => {})
      return { ok: false, pushedSessions: 0, pulledBundles: 0, error: message }
    }

    const pushBody: SyncPushRequest = sanitizeSyncPushRequest({
      device: hubDevice,
      cursor: nowIso,
      ...(opts.callbackUrl ? { callbackUrl: opts.callbackUrl } : {}),
      sessions: localData.sessions,
      dailyEntries: (supportsMerge ? localData.dailyEntries : localData.dailyEntries.filter(day => localData.legacyDailyDates?.has(day.date) ?? !Object.hasOwn(day.providers, 'hermes'))).filter(day => !opts.historyFrom || (day.date >= opts.historyFrom && day.date <= nowIso.slice(0, 10))),
      ...(localData.yieldRecords ? { yieldRecords: localData.yieldRecords } : {}),
      ...(localData.optimizeFindings ? { optimizeFindings: localData.optimizeFindings } : {}),
      ...(localData.quotaSnapshots ? { quotaSnapshots: localData.quotaSnapshots } : {}),
      ...(!opts.historyFrom ? { accounts: localData.accounts } : {}),
    }, hubDevice.id)

    let pushBatches: string[]
    try {
      pushBatches = encodePushBatches(pushBody)
    } catch (err) {
      const error = redactSensitiveText(err instanceof Error ? err.message : String(err), 200)
      if (!opts.historyFrom) await writeSyncState({ ...state, lastSyncError: error }, statePath).catch(() => {})
      return { ok: false, pushedSessions: 0, pulledBundles: 0, error }
    }

    try {
      // 1. Push local incremental changes
      let pushFailed = false
      for (const batch of pushBatches) {
        const pushRes = await fetch(`${baseUrl}/api/v1/sync/push`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${token.syncToken}`,
          },
          body: batch,
          signal: combineSignals(timeoutMs, opts.signal),
          redirect: 'error',
        })
        if (!pushRes.ok) {
          lastError = `push_failed_${pushRes.status}`
          pushFailed = true
          break
        }
        if (pushBatches.length > 1) {
          const result = await pushRes.json() as { batchCursorVersion?: number }
          if (result.batchCursorVersion !== 1) {
            lastError = 'hub_batch_sync_upgrade_required'
            pushFailed = true
            break
          }
        }
      }
      if (pushFailed) continue

      // 2. Pull remote device bundles
      const meta = await store.readDevicesMeta()
      const pullUrl = new URL(`${baseUrl}/api/v1/sync/pull`)
      pullUrl.searchParams.set('exclude', hubDevice.id)
      if (!opts.force && state.lastHubId === hub.id && Object.keys(meta.cursors).length > 0) {
        pullUrl.searchParams.set('cursors', JSON.stringify(meta.cursors))
      }
      const pullRes = await fetch(pullUrl.toString(), {
        headers: { Authorization: `Bearer ${token.syncToken}` },
        signal: combineSignals(timeoutMs, opts.signal),
        redirect: 'error',
      })
      if (!pullRes.ok) {
        lastError = `pull_failed_${pullRes.status}`
        continue
      }

      const pullData = (await pullRes.json()) as SyncPullResponse
      for (const bundle of pullData.bundles ?? []) {
        await store.applyRemoteBundle(bundle)
      }
      for (const remote of pullData.devices ?? []) {
        if (!remote || typeof remote.id !== 'string' || remote.id === hubDevice.id) continue
        try {
          const ref = sanitizeDeviceRef(remote)
          await store.upsertDeviceMeta({ ...ref, registeredAt: new Date().toISOString(),
            ...(typeof remote.online === 'boolean' ? { online: remote.online } : {}),
            ...(Array.isArray(remote.accounts) ? { accounts: remote.accounts.map(sanitizeAccountRef).filter((a): a is AccountRef => !!a) } : {}),
            ...(typeof remote.lastSyncAt === 'string' && Number.isFinite(Date.parse(remote.lastSyncAt)) ? { lastSyncAt: remote.lastSyncAt } : {}) })
        } catch { /* reject invalid IDs from remote */ }
      }

      const nextState: SyncState = {
        version: 1,
        pushCursor: opts.urgent ? state.pushCursor : nowIso,
        lastSyncAt: nowIso,
        lastHubId: hub.id,
        hubCursors: opts.urgent ? hubCursors : { ...hubCursors, [hub.id]: nowIso },
        hubCapabilities: opts.urgent || !capabilityKnown ? state.hubCapabilities : { ...state.hubCapabilities, [hub.id]: supportsMerge },
      }
      if (!opts.historyFrom) await writeSyncState(nextState, statePath).catch(() => {})

      return {
        ok: true,
        hubId: hub.id,
        hubUrl: baseUrl,
        pushedSessions: localData.sessions.length,
        pushedYield: localData.yieldRecords?.length ?? 0,
        pushedOptimize: localData.optimizeFindings?.length ?? 0,
        pushedQuota: localData.quotaSnapshots?.length ?? 0,
        pulledBundles: pullData.bundles?.length ?? 0,
        cursor: nowIso,
      }
    } catch (err) {
      lastError = redactSensitiveText(err instanceof Error ? err.message : String(err), 200)
    }
  }

  const safeError = redactSensitiveText(lastError, 200)
  if (!opts.historyFrom) await writeSyncState({ ...state, lastSyncError: safeError }, statePath).catch(() => {})
  return {
    ok: false,
    pushedSessions: 0,
    pulledBundles: 0,
    error: safeError,
  }
}

export type RemoteSessionWhyResult =
  | { available: true; payload: unknown }
  | { available: false; reason: 'device_offline' | 'no_hub' | 'error'; deviceId: string; deviceName?: string; message?: string }

/**
 * Proxy `sessions --id <id> --why` for a remote session through the configured Hub.
 * Returns structured offline degradation instead of throwing when hub/source is unreachable.
 */
export async function fetchRemoteSessionWhy(
  deviceId: string,
  sessionId: string,
  opts: { config?: CodeburnConfig; authStore?: HubAuthStore; timeoutMs?: number } = {},
): Promise<RemoteSessionWhyResult> {
  const config = opts.config ?? (await readConfig())
  const hubs = config.hubs ?? []
  if (hubs.length === 0) {
    return { available: false, reason: 'no_hub', deviceId }
  }
  const auth = opts.authStore ?? (await readHubAuth())
  const timeoutMs = opts.timeoutMs ?? 6000

  for (const hub of hubs) {
    const token = resolveHubToken(hub, auth)
    if (!token) continue
    const baseUrl = hub.url.replace(/\/+$/, '')
    try {
      const url = new URL(`${baseUrl}/api/v1/devices/${encodeURIComponent(deviceId)}/session-why`)
      url.searchParams.set('sessionId', sessionId)
      const res = await fetch(url.toString(), {
        headers: { Authorization: `Bearer ${token.syncToken}` },
        signal: AbortSignal.timeout(timeoutMs),
        redirect: 'error',
      })
      if (res.ok) {
        return { available: true, payload: await res.json() }
      }
      if (res.status === 503) {
        const body = (await res.json().catch(() => ({}))) as { deviceName?: string }
        return {
          available: false,
          reason: 'device_offline',
          deviceId,
          deviceName: body.deviceName ?? deviceId,
        }
      }
    } catch {
      /* try next hub */
    }
  }

  return {
    available: false,
    reason: 'device_offline',
    deviceId,
    deviceName: deviceId,
  }
}

export type SpokeWhyServerHandle = {
  url: string
  stop: () => Promise<void>
}

function safeTokenEqual(a: string, b: string): boolean {
  const ab = Buffer.from(a)
  const bb = Buffer.from(b)
  return ab.length === bb.length && timingSafeEqual(ab, bb)
}

/**
 * Start an authenticated local callback HTTP server on a Spoke device so the Hub
 * can proxy `sessions --id <id> --why` on demand while this device is online.
 * Verifies `Authorization: Bearer <authToken>` on every request.
 */
export async function startSpokeWhyServer(opts: {
  authToken: string
  host?: string
  port?: number
  resolveWhy?: (sessionId: string) => Promise<SessionWhy | null>
}): Promise<SpokeWhyServerHandle> {
  const host = opts.host ?? '127.0.0.1'
  const port = opts.port ?? 0

  const resolveLocalWhy = opts.resolveWhy ?? (async (sessionId: string) => {
    const resolved = await resolveSessionWhy(sessionId, { deviceId: 'local' })
    if (!resolved || !resolved.available) return null
    return fitWhyJson(resolved.why)
  })

  const send = (res: ServerResponse, status: number, body: unknown) => {
    res.writeHead(status, {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
    })
    res.end(JSON.stringify(body))
  }

  const server: Server = createServer((req: IncomingMessage, res: ServerResponse) => {
    void (async () => {
      const auth = req.headers.authorization
      const presented = auth?.startsWith('Bearer ') ? auth.slice('Bearer '.length).trim() : ''
      if (!presented || !safeTokenEqual(presented, opts.authToken)) {
        return send(res, 401, { error: 'unauthorized' })
      }
      const reqUrl = new URL(req.url ?? '/', `http://${req.headers.host || '127.0.0.1'}`)
      if (req.method !== 'GET' || reqUrl.pathname !== '/session-why') {
        return send(res, 404, { error: 'not_found' })
      }
      const sessionId = reqUrl.searchParams.get('sessionId')?.trim()
      if (!sessionId) {
        return send(res, 400, { error: 'missing_session_id' })
      }
      const why = await resolveLocalWhy(sessionId)
      if (!why) {
        return send(res, 404, { error: 'session_not_found' })
      }
      return send(res, 200, why)
    })().catch(err => {
      if (!res.headersSent) {
        send(res, 500, { error: redactSensitiveText(err instanceof Error ? err.message : 'internal_error', 120) })
      }
    })
  })

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(port, host, () => {
      server.off('error', reject)
      resolve()
    })
  })
  const addr = server.address() as AddressInfo
  return {
    url: `http://${addr.address}:${addr.port}`,
    stop: () => new Promise<void>(resolve => server.close(() => resolve())),
  }
}

/** Poll only configured authenticated hubs; never accept a destination from a peer. */
export async function runWhyWorker(signal?: AbortSignal, opts: { config?: CodeburnConfig; authStore?: HubAuthStore; resolveWhy?: (id: string) => Promise<SessionWhy | null> } = {}): Promise<void> {
  while (!signal?.aborted) {
    const config = opts.config ?? await readConfig().catch(() => null)
    const auth = opts.authStore ?? await readHubAuth()
    for (const hub of config?.hubs ?? []) {
      const token = resolveHubToken(hub, auth)
      if (!token || signal?.aborted) continue
      const base = hub.url.replace(/\/+$/, '')
      try {
        const headers = { Authorization: `Bearer ${token.syncToken}` }
        const response = await fetch(`${base}/api/v1/why/poll`, { headers, signal: combineSignals(4000, signal), redirect: 'error' })
        if (!response.ok) continue
        const task = await response.json() as { id?: string; sessionId?: string }
        if (!task.id || !task.sessionId) continue
        const result = opts.resolveWhy ? null : await resolveSessionWhy(task.sessionId, { deviceId: 'local' })
        const why = opts.resolveWhy ? await opts.resolveWhy(task.sessionId) : result?.available ? result.why : null
        const payload = why ? sanitizeWhyDiagnostics(why, task.sessionId) : null
        await fetch(`${base}/api/v1/why/respond`, { method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' },
          body: JSON.stringify({ id: task.id, payload }), signal: combineSignals(4000, signal), redirect: 'error' })
      } catch { /* retry configured hubs */ }
    }
    await new Promise<void>(resolve => {
      const done = () => { clearTimeout(timer); signal?.removeEventListener('abort', done); resolve() }
      const timer = setTimeout(done, config?.hubs?.length ? 1000 : 30_000)
      signal?.addEventListener('abort', done, { once: true })
    })
  }
}
