import { createHash, randomBytes } from 'crypto'
import { mkdir, readFile, rename, writeFile } from 'fs/promises'
import { homedir } from 'os'
import { dirname, join } from 'path'

import { readExistingTextFile } from './cache-dir.js'
import { acquireCacheRefreshLock } from './cache-refresh-lock.js'
import {
  observeClaudeIdentities,
  readIdentityLog,
  resolveClaudeAccountForSession,
  UNATTRIBUTED,
  type IdentityLog,
} from './claude-identity.js'
import { getConfigDir, type CodeburnConfig } from './config.js'
import { inferSessionProvider } from './session-output.js'
import type { AccountRef, AccountRule, ProjectSummary, SessionSummary } from './types.js'

export const ACCOUNT_UNATTRIBUTED = UNATTRIBUTED

export function hasHermesBillingMappings(config: CodeburnConfig | undefined): boolean {
  const rules = config?.hermesBillingAccounts
  return !!rules && ((typeof rules.zai === 'string' && /^zcode-[0-9a-f]{12}$/.test(rules.zai)) ||
    (typeof rules['openai-codex'] === 'string' && /^codex-[0-9a-f]{12}$/.test(rules['openai-codex'])))
}

export function antigravityFallbackId(config: CodeburnConfig | undefined, deviceId: string): string | undefined {
  const rule = config?.antigravityFallbackAccount
  return rule && typeof rule.id === 'string' && /^antigravity-manual-[0-9a-f]{12}$/.test(rule.id)
    && Array.isArray(rule.deviceIds) && rule.deviceIds.includes(deviceId) ? rule.id : undefined
}

export type AccountObservationEntry = {
  provider: string
  accountId: string
  label?: string
  plan?: string
  observedAt: string
  lastObservedAt?: string
  deviceId: string
}

export type AccountLog = {
  version: 1
  entries: AccountObservationEntry[]
}

export type AccountResolverOptions = {
  deviceId: string
  deviceName?: string
  config?: CodeburnConfig
  /** Whether to probe local credential files to record fresh observations (default: true). */
  observe?: boolean
  now?: Date
  /** Optional override for reading ~/.codex/auth.json path (used in tests). */
  codexAuthPath?: string
  /** Optional provider returning raw BigModel/ZCode API key for irreversible hashing (never persisted). */
  zcodeKeyProvider?: () => Promise<string | null> | string | null
  /** Optional provider returning Antigravity account identifier/label for irreversible hashing. */
  antigravityAccountProvider?: () => Promise<{ rawId: string; label?: string; plan?: string } | null> | { rawId: string; label?: string; plan?: string } | null
}

export function accountLogPath(): string {
  return join(getConfigDir(), 'account-log.v1.json')
}

/** Irreversible 12-hex-char SHA-256 digest (48 bits). Never stores raw tokens or keys. */
export function shortAccountHash(raw: string): string {
  return createHash('sha256').update(raw).digest('hex').slice(0, 12)
}

export async function readAccountLog(): Promise<AccountLog> {
  const file = await readExistingTextFile(accountLogPath())
  if (file.status !== 'ok') return { version: 1, entries: [] }
  try {
    const parsed = JSON.parse(file.text) as Partial<AccountLog>
    if (parsed?.version === 1 && Array.isArray(parsed.entries)) {
      return {
        version: 1,
        entries: parsed.entries.filter(
          (e): e is AccountObservationEntry =>
            !!e &&
            typeof e.provider === 'string' &&
            typeof e.accountId === 'string' &&
            typeof e.observedAt === 'string' &&
            typeof e.deviceId === 'string',
        ),
      }
    }
  } catch {
    /* ignore corrupt log */
  }
  return { version: 1, entries: [] }
}

async function writeAccountLog(log: AccountLog): Promise<void> {
  const path = accountLogPath()
  await mkdir(dirname(path), { recursive: true, mode: 0o700 })
  const tmp = `${path}.${randomBytes(8).toString('hex')}.tmp`
  await writeFile(tmp, JSON.stringify(log, null, 2) + '\n', { mode: 0o600 })
  await rename(tmp, path)
}

async function updateAccountLog(update: (log: AccountLog) => boolean): Promise<AccountLog> {
  const cacheDir = dirname(accountLogPath())
  await mkdir(cacheDir, { recursive: true, mode: 0o700 })
  const deadline = Date.now() + 1_000
  for (;;) {
    const lock = await acquireCacheRefreshLock({ cacheDir, lockFile: 'account-log.write.lock', waitMs: Math.max(0, deadline - Date.now()), pollMs: 10 })
    if (lock.outcome === 'completed-by-other' && Date.now() < deadline) continue
    if (lock.outcome !== 'acquired') return readAccountLog()
    try {
      const log = await readAccountLog()
      if (update(log) && await lock.handle.verifyStillOwner()) await writeAccountLog(log)
      return log
    } finally {
      await lock.handle.release()
    }
  }
}

function decodeJwtPayload(jwt: string): Record<string, unknown> | null {
  const parts = jwt.split('.')
  if (parts.length < 2) return null
  try {
    const b64 = parts[1]!.replace(/-/g, '+').replace(/_/g, '/')
    const padded = b64 + '='.repeat((4 - (b64.length % 4)) % 4)
    const parsed = JSON.parse(Buffer.from(padded, 'base64').toString('utf-8')) as unknown
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : null
  } catch {
    return null
  }
}

/**
 * Extract an irreversible short account hash from ~/.codex/auth.json.
 * Never returns or persists plaintext JWTs, access tokens, or raw emails.
 */
export async function observeCodexAccount(
  authPath?: string,
): Promise<{ accountId: string; label: string; plan?: string } | null> {
  const codexHome = process.env['CODEX_HOME']?.trim() || join(homedir(), '.codex')
  const filePath = authPath ?? join(codexHome, 'auth.json')
  try {
    const raw = JSON.parse(await readFile(filePath, 'utf-8')) as Record<string, unknown>
    const tokens = (raw.tokens && typeof raw.tokens === 'object' ? raw.tokens : null) as Record<string, unknown> | null
    const accountIdRaw = typeof tokens?.account_id === 'string' ? tokens.account_id.trim() : ''
    const idToken = typeof tokens?.id_token === 'string' ? tokens.id_token.trim() : ''
    const accessToken = typeof tokens?.access_token === 'string' ? tokens.access_token.trim() : ''

    let seed = accountIdRaw
    let plan: string | undefined
    const jwtPayload = (idToken ? decodeJwtPayload(idToken) : null) ?? (accessToken ? decodeJwtPayload(accessToken) : null)
    if (jwtPayload) {
      const authClaim = jwtPayload['https://api.openai.com/auth'] as Record<string, unknown> | undefined
      if (typeof authClaim?.chatgpt_plan_type === 'string' && authClaim.chatgpt_plan_type.trim()) {
        plan = authClaim.chatgpt_plan_type.trim()
      }
      if (!seed) {
        const sub = typeof jwtPayload.sub === 'string' ? jwtPayload.sub.trim() : ''
        const email = typeof jwtPayload.email === 'string' ? jwtPayload.email.trim().toLowerCase() : ''
        seed = (typeof authClaim?.chatgpt_account_id === 'string' && authClaim.chatgpt_account_id.trim()) || sub || email
      }
    }
    if (!seed) {
      const apiKey = typeof raw.OPENAI_API_KEY === 'string' ? raw.OPENAI_API_KEY.trim() : ''
      if (apiKey) seed = `apikey:${apiKey}`
    }
    if (!seed) return null
    const hash = shortAccountHash(`codex:${seed}`)
    return { accountId: `codex-${hash}`, label: `codex-${hash.slice(0, 6)}`, ...(plan ? { plan } : {}) }
  } catch {
    return null
  }
}

/**
 * Compute an irreversible 12-hex fingerprint for ZCode / BigModel API key.
 * Never persists the raw key.
 */
export async function observeZcodeAccount(
  keyProvider?: () => Promise<string | null> | string | null,
): Promise<{ accountId: string; label: string } | null> {
  try {
    const rawKey = keyProvider
      ? await keyProvider()
      : (process.env['BIGMODEL_API_KEY'] || process.env['ZHIPU_API_KEY'] || process.env['ZCODE_API_KEY'] || null)
    const trimmed = typeof rawKey === 'string' ? rawKey.trim() : ''
    if (!trimmed) return null
    const hash = shortAccountHash(`zcode:${trimmed}`)
    return { accountId: `zcode-${hash}`, label: `zcode-${hash.slice(0, 6)}` }
  } catch {
    return null
  }
}

export async function observeAntigravityAccount(
  provider?: () => Promise<{ rawId: string; label?: string; plan?: string } | null> | { rawId: string; label?: string; plan?: string } | null,
): Promise<{ accountId: string; label: string; plan?: string } | null> {
  if (!provider) return null
  try {
    const res = await provider()
    const rawId = res?.rawId?.trim()
    if (!rawId) return null
    const hash = shortAccountHash(`antigravity:${rawId}`)
    return {
      accountId: `antigravity-${hash}`,
      label: res?.label?.trim() || `antigravity-${hash.slice(0, 6)}`,
      ...(res?.plan ? { plan: res.plan } : {}),
    }
  } catch {
    return null
  }
}

function appendObservationIfChanged(
  log: AccountLog,
  obs: AccountObservationEntry,
): boolean {
  const last = log.entries
    .filter(e => e.deviceId === obs.deviceId && e.provider === obs.provider)
    .at(-1)
  if (last && last.accountId === obs.accountId && (!obs.plan || last.plan === obs.plan)) {
    return false
  }
  log.entries.push(obs)
  return true
}

/** Record a verified, derived credential observation supplied by the desktop quota reader. */
export async function recordZcodeObservation(deviceId: string, accountId: string, observedAt: string): Promise<void> {
  if (!/^zcode-[0-9a-f]{12}$/.test(accountId) || !Number.isFinite(Date.parse(observedAt))) return
  await updateAccountLog(log => {
    const latest = log.entries.filter(e => e.deviceId === deviceId && e.provider === 'zcode').at(-1)
    const previous = latest ? Date.parse(latest.lastObservedAt ?? latest.observedAt) : NaN
    const current = Date.parse(observedAt)
    if (latest && previous >= current) return false
    if (latest && latest.accountId === accountId && current - previous <= 10 * 60_000) latest.lastObservedAt = observedAt
    else log.entries.push({ provider: 'zcode', accountId, label: accountId.slice(0, 12), observedAt, deviceId })
    return true
  })
}

export async function observeLocalAccounts(opts: AccountResolverOptions): Promise<AccountLog> {
  const now = opts.now ?? new Date()
  await observeClaudeIdentities(now).catch(() => {})

  const [codex, zcode, antigravity] = await Promise.all([
    observeCodexAccount(opts.codexAuthPath),
    opts.zcodeKeyProvider ? observeZcodeAccount(opts.zcodeKeyProvider) : Promise.resolve(null),
    observeAntigravityAccount(opts.antigravityAccountProvider),
  ])

  return updateAccountLog(log => {
    let dirty = false
    if (codex) {
      dirty = appendObservationIfChanged(log, {
        provider: 'codex',
        accountId: codex.accountId,
        label: codex.label,
        ...(codex.plan ? { plan: codex.plan } : {}),
        observedAt: now.toISOString(),
        deviceId: opts.deviceId,
      }) || dirty
    }
    if (zcode) {
      dirty = appendObservationIfChanged(log, {
        provider: 'zcode',
        accountId: zcode.accountId,
        label: zcode.label,
        observedAt: now.toISOString(),
        deviceId: opts.deviceId,
      }) || dirty
    }
    if (antigravity) {
      dirty = appendObservationIfChanged(log, {
        provider: 'antigravity',
        accountId: antigravity.accountId,
        label: antigravity.label,
        ...(antigravity.plan ? { plan: antigravity.plan } : {}),
        observedAt: now.toISOString(),
        deviceId: opts.deviceId,
      }) || dirty
    }

    return dirty
  }).catch(() => readAccountLog())
}

function primarySessionModel(session: SessionSummary): string | undefined {
  let bestModel: string | undefined
  let bestScore = -1
  for (const [model, stats] of Object.entries(session.modelBreakdown ?? {})) {
    const score = stats.costUSD > 0 ? stats.costUSD : stats.calls
    if (score > bestScore) {
      bestScore = score
      bestModel = model
    }
  }
  return bestModel
}

function matchesAccountRule(
  rule: AccountRule,
  session: SessionSummary,
  provider: string,
  deviceId: string,
): boolean {
  if (rule.provider.toLowerCase() !== provider.toLowerCase()) return false
  if (rule.deviceId && rule.deviceId !== deviceId) return false
  if (rule.configDir) {
    const sourcePath = session.source?.path ?? session.workingDirectory ?? ''
    if (!sourcePath.startsWith(rule.configDir)) return false
  }
  if (rule.modelPrefix) {
    const primary = primarySessionModel(session)
    const allModels = Object.keys(session.modelBreakdown ?? {})
    const prefix = rule.modelPrefix.toLowerCase()
    const matched =
      (primary && primary.toLowerCase().startsWith(prefix)) ||
      allModels.some(m => m.toLowerCase().startsWith(prefix))
    if (!matched) return false
  }
  return true
}

function matchesBackfillRule(rule: import('./types.js').AccountBackfillRule, session: SessionSummary, provider: string, deviceId: string): boolean {
  if (!rule.id?.trim() || rule.id === ACCOUNT_UNATTRIBUTED || !rule.deviceId || rule.deviceId !== deviceId) return false
  const utc = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/
  if (typeof rule.from !== 'string' || typeof rule.until !== 'string' || !utc.test(rule.from) || !utc.test(rule.until)) return false
  const from = Date.parse(rule.from), until = Date.parse(rule.until)
  if (!Number.isFinite(from) || !Number.isFinite(until) || from >= until || !matchesAccountRule(rule, session, provider, deviceId)) return false
  // A session has one account; keep cross-boundary sessions unresolved.
  const timestamps = [session.firstTimestamp, session.lastTimestamp, ...session.turns.flatMap(t => [t.timestamp, ...t.assistantCalls.map(c => c.timestamp)])]
  return timestamps.every(t => t && Number.isFinite(Date.parse(t)) && Date.parse(t) >= from && Date.parse(t) < until)
}

function observedAccountAt(
  log: AccountLog,
  deviceId: string,
  provider: string,
  startedAt: string,
): AccountRef | null {
  const startMs = Date.parse(startedAt)
  const matching = log.entries.filter(e => e.deviceId === deviceId && e.provider === provider)
  if (matching.length === 0) return null

  let chosen: AccountObservationEntry | undefined
  for (const entry of matching) {
    const obsMs = Date.parse(entry.observedAt)
    if (!Number.isNaN(startMs) && !Number.isNaN(obsMs) && obsMs <= startMs) {
      chosen = entry
    }
  }
  // If session predates the first observation on this device, do not retroactively misattribute
  // unless there is an explicit rule or default account.
  if (!chosen) return null
  // A quota observation establishes the credential only near the observation,
  // not indefinitely after a logout or switch that we did not observe.
  const lastObservedMs = Date.parse(chosen.lastObservedAt ?? chosen.observedAt)
  const boundedLastMs = Number.isFinite(lastObservedMs) && lastObservedMs >= Date.parse(chosen.observedAt) ? lastObservedMs : Date.parse(chosen.observedAt)
  if (provider === 'zcode' && startMs - boundedLastMs > 10 * 60_000) return null
  return {
    id: chosen.accountId,
    provider,
    label: chosen.label || chosen.accountId,
    ...(chosen.plan ? { plan: chosen.plan } : {}),
  }
}

function applyAlias(account: AccountRef, aliases?: Record<string, string>): AccountRef {
  const override = aliases?.[account.id]?.trim()
  if (!override) return account
  return { ...account, label: override }
}

/**
 * Resolve account attribution for a single session following the strict 4-level priority:
 * 1. Native session account / legacy Claude identity
 * 2. Local credential observation log (Claude, Codex, ZCode, Antigravity)
 * 3. Explicit accountRules (provider + deviceId / configDir / modelPrefix — supports opencode, pi, etc.)
 * 4. Device default account fallback -> `unattributed`
 * Finally applies `config.accountAliases` to display label.
 */
export function resolveSessionAccount(
  session: SessionSummary,
  ctx: {
    deviceId: string
    config?: CodeburnConfig
    accountLog: AccountLog
    claudeLog: IdentityLog | null
  },
): AccountRef {
  const provider = inferSessionProvider(session)
  const aliases = ctx.config?.accountAliases
  const effectiveDeviceId = session.device?.id ?? ctx.deviceId

  // Level 1: Native account or legacy Claude identity
  if (session.account && session.account.id && session.account.id !== ACCOUNT_UNATTRIBUTED && session.account.id !== `${provider}-unidentified-${effectiveDeviceId}`) {
    return applyAlias(
      {
        id: session.account.id,
        provider: session.account.provider || provider,
        label: session.account.label || session.account.id,
        ...(session.account.plan ? { plan: session.account.plan } : {}),
      },
      aliases,
    )
  }
  if (session.identity && session.identity.hash && session.identity.hash !== ACCOUNT_UNATTRIBUTED) {
    return applyAlias(
      {
        id: session.identity.hash,
        provider,
        label: session.identity.label || session.identity.hash,
        ...(session.identity.plan ? { plan: session.identity.plan } : {}),
      },
      aliases,
    )
  }

  // Level 2: Local credential observation logs
  if (provider === 'claude' && ctx.claudeLog) {
    const claudeAcct = resolveClaudeAccountForSession(ctx.claudeLog, session)
    if (claudeAcct) {
      return applyAlias(
        {
          id: claudeAcct.hash,
          provider: 'claude',
          label: claudeAcct.label,
          ...(claudeAcct.plan ? { plan: claudeAcct.plan } : {}),
        },
        aliases,
      )
    }
  } else {
    const observed = observedAccountAt(ctx.accountLog, effectiveDeviceId, provider, session.firstTimestamp)
    if (observed) {
      return applyAlias(observed, aliases)
    }
  }

  // Level 3: Explicit accountRules
  for (const rule of ctx.config?.accountRules ?? []) {
    if (matchesAccountRule(rule, session, provider, effectiveDeviceId)) {
      return applyAlias(
        {
          id: rule.id,
          provider,
          label: rule.label || rule.id,
          ...(rule.plan ? { plan: rule.plan } : {}),
        },
        aliases,
      )
    }
  }

  for (const rule of ctx.config?.accountBackfillRules ?? []) {
    if (matchesBackfillRule(rule, session, provider, effectiveDeviceId)) {
      return applyAlias({ id: rule.id, provider, label: rule.label || rule.id, ...(rule.plan ? { plan: rule.plan } : {}) }, aliases)
    }
  }

  // Level 4: Device default account fallback -> unattributed
  const defaultAccountId = ctx.config?.deviceDefaultAccounts?.[effectiveDeviceId]?.[provider]?.trim()
  if (defaultAccountId) {
    return applyAlias(
      {
        id: defaultAccountId,
        provider,
        label: defaultAccountId,
      },
      aliases,
    )
  }

  const antigravity = antigravityFallbackId(ctx.config, effectiveDeviceId)
  if (provider === 'antigravity' && antigravity) {
    return applyAlias({ id: antigravity, provider, label: 'Antigravity' }, aliases)
  }

  return {
    id: ACCOUNT_UNATTRIBUTED,
    provider,
    label: ACCOUNT_UNATTRIBUTED,
  }
}

export async function applyAccounts(
  projects: ProjectSummary[],
  opts: AccountResolverOptions,
): Promise<ProjectSummary[]> {
  const accountLog = opts.observe === false
    ? await readAccountLog()
    : await observeLocalAccounts(opts)
  const claudeLog = await readIdentityLog().catch(() => null)
  const deviceRef = { id: opts.deviceId, name: opts.deviceName || opts.config?.deviceName || opts.deviceId }

  const stamp = (session: SessionSummary): SessionSummary => {
    let account = resolveSessionAccount(session, {
      deviceId: opts.deviceId,
      config: opts.config,
      accountLog,
      claudeLog,
    })
    let turns = session.turns
    const hasCallAccounts = session.turns.some(turn => turn.assistantCalls.some(call => !!call.account))
    const provider = inferSessionProvider(session)
    const effectiveDeviceId = session.device?.id ?? opts.deviceId
    const calls = session.turns.flatMap(turn => turn.assistantCalls)
    const crossesBackfill = (provider === 'codex' || provider === 'zcode' || (provider === 'opencode' && opts.config?.accountBackfillRules?.some(rule => rule.provider.toLowerCase() === provider && rule.dailyDate))) &&
      (!session.account?.id || session.account.id === ACCOUNT_UNATTRIBUTED || session.account.id === `${provider}-unidentified-${effectiveDeviceId}`) &&
      !session.identity?.hash && (opts.config?.accountBackfillRules ?? []).some(rule => {
        if (provider === 'opencode' && !rule.dailyDate) return false
        if (!rule.id?.trim() || rule.id === ACCOUNT_UNATTRIBUTED || !rule.deviceId || rule.deviceId !== effectiveDeviceId || !matchesAccountRule(rule, session, provider, effectiveDeviceId)) return false
        const utc = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/
        if (!utc.test(rule.from ?? '') || !utc.test(rule.until ?? '')) return false
        const from = Date.parse(rule.from), until = Date.parse(rule.until)
        if (!Number.isFinite(from) || !Number.isFinite(until) || from >= until) return false
        const times = calls.map(call => Date.parse(call.timestamp))
        return times.some(time => Number.isFinite(time) && time >= from && time < until) && !matchesBackfillRule(rule, session, provider, effectiveDeviceId)
      })
    if (crossesBackfill) {
      turns = session.turns.map(turn => ({ ...turn, assistantCalls: turn.assistantCalls.map(call => {
        if (call.account && call.account.id !== ACCOUNT_UNATTRIBUTED && call.account.id !== `${provider}-unidentified-${effectiveDeviceId}`) return { ...call, account: applyAlias(call.account, opts.config?.accountAliases) }
        const point = { ...session, firstTimestamp: call.timestamp, lastTimestamp: call.timestamp, modelBreakdown: { [call.model]: { calls: 1, costUSD: call.costUSD, savingsUSD: 0, tokens: call.usage } }, turns: [{ ...turn, timestamp: call.timestamp, assistantCalls: [call] }] }
        return { ...call, account: resolveSessionAccount(point, { deviceId: opts.deviceId, config: opts.config, accountLog, claudeLog }) }
      }) }))
      account = turns.flatMap(turn => turn.assistantCalls).find(call => !call.supplementaryAccounting)?.account ?? { id: ACCOUNT_UNATTRIBUTED, provider, label: ACCOUNT_UNATTRIBUTED }
    }
    const hermesRules = provider === 'hermes' ? (opts.config?.accountBackfillRules ?? []).filter(rule => rule.provider.toLowerCase() === 'hermes' && rule.deviceId === effectiveDeviceId) : []
    if (provider === 'hermes' && hasHermesBillingMappings(opts.config) && (account.id === ACCOUNT_UNATTRIBUTED || hasCallAccounts || (hermesRules.length > 0 && (!session.account?.id || session.account.id === ACCOUNT_UNATTRIBUTED)))) {
      turns = session.turns.map(turn => ({ ...turn, assistantCalls: turn.assistantCalls.map(call => {
        if (call.account && call.account.id !== ACCOUNT_UNATTRIBUTED) return { ...call, account: applyAlias(call.account, opts.config?.accountAliases) }
        const channel = call.provider === 'hermes' ? call.hermesBillingChannel : undefined
        const provider = channel === 'zai' ? 'zcode' : channel === 'openai-codex' ? 'codex' : undefined
        const id = channel && provider ? opts.config?.hermesBillingAccounts?.[channel] : undefined
        const point = { ...session, firstTimestamp: call.timestamp, lastTimestamp: call.timestamp, modelBreakdown: { [call.model]: { calls: 1, costUSD: call.costUSD, savingsUSD: 0, tokens: call.usage } }, turns: [{ ...turn, timestamp: call.timestamp, assistantCalls: [call] }] }
        const rule = (!session.account?.id || session.account.id === ACCOUNT_UNATTRIBUTED || call.account?.id === ACCOUNT_UNATTRIBUTED)
          ? hermesRules.find(rule => matchesBackfillRule(rule, point, 'hermes', effectiveDeviceId)) : undefined
        const fallback = rule ? applyAlias({ id: rule.id, provider: 'hermes', label: rule.label || rule.id }, opts.config?.accountAliases) : undefined
        const assigned = provider && typeof id === 'string' && new RegExp(`^${provider}-[0-9a-f]{12}$`).test(id)
          ? applyAlias({ id, provider, label: id.slice(0, 12) }, opts.config?.accountAliases)
          : fallback ?? { id: ACCOUNT_UNATTRIBUTED, provider: 'hermes', label: ACCOUNT_UNATTRIBUTED }
        return { ...call, account: assigned }
      }) }))
      if (account.id === ACCOUNT_UNATTRIBUTED) account = turns.flatMap(t => t.assistantCalls).find(c => !c.supplementaryAccounting)?.account ?? account
    }
    return {
      ...session,
      device: session.device ?? deviceRef,
      account,
      ...(turns !== session.turns ? { turns } : {}),
    }
  }

  return projects.map(project => ({
    ...project,
    sessions: project.sessions.map(stamp),
    ...(project.subagentAnchors ? { subagentAnchors: project.subagentAnchors.map(stamp) } : {}),
  }))
}
