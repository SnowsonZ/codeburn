import { reconcileProviderAccountDays } from '../daily-cache.js'
import { indexedMirrorRecords } from './mirror-session-index.js'
import { randomBytes } from 'crypto'
import { existsSync } from 'fs'
import { chmod, mkdir, readdir, readFile, rename, stat, unlink, writeFile } from 'fs/promises'
import { dirname, join } from 'path'

import { behavioralCallWeight, isBehavioralTurn } from '../behavioral-weight.js'
import { getCodeburnCacheDir } from '../cache-dir.js'
import type { DailyEntry } from '../daily-cache.js'
import { modelRowKey } from '../models.js'
import { inferSessionProvider } from '../session-output.js'
import type { ClassifiedTurn, DateRange, SessionSummary, TaskCategory } from '../types.js'
import {
  sanitizeDailyEntry,
  sanitizeDeviceRef,
  sanitizeOptimizeFinding,
  sanitizeOutboundSession,
  sanitizeQuotaSnapshot,
  sanitizeYieldRecord,
  type DeviceRegistration,
  type DevicesMeta,
  type OptimizeFindingRecord,
  type QuotaSnapshotRecord,
  type RemoteMirrorBundle,
  type SyncedSessionRecord,
  type YieldSessionRecord,
} from './types.js'

const SAFE_DEVICE_ID_RE = /^[A-Za-z0-9._-]{1,64}$/
const MONTH_KEY_RE = /^\d{4}-\d{2}$/

export function validateDeviceId(deviceId: string): string {
  const trimmed = deviceId.trim()
  if (!SAFE_DEVICE_ID_RE.test(trimmed) || trimmed === '.' || trimmed === '..') {
    throw new Error(`Invalid deviceId: ${deviceId}`)
  }
  return trimmed
}

export function monthKeyFromTimestamp(timestamp: string): string {
  const d = new Date(timestamp)
  if (Number.isNaN(d.getTime())) return '1970-01'
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`
}

async function ensurePrivateDir(dirPath: string): Promise<void> {
  await mkdir(dirPath, { recursive: true, mode: 0o700 })
  await chmod(dirPath, 0o700).catch(() => {})
}

async function atomicWriteJson(filePath: string, data: unknown): Promise<void> {
  await ensurePrivateDir(dirname(filePath))
  const tmpPath = `${filePath}.${randomBytes(8).toString('hex')}.tmp`
  await writeFile(tmpPath, JSON.stringify(data, null, 2) + '\n', { mode: 0o600 })
  await chmod(tmpPath, 0o600).catch(() => {})
  try {
    await rename(tmpPath, filePath)
  } catch (err) {
    await unlink(tmpPath).catch(() => {})
    throw err
  }
}

function missingFile(error: NodeJS.ErrnoException): null {
  if (error.code === 'ENOENT') return null
  throw error
}

async function readJsonOrDefault<T>(filePath: string, fallback: T): Promise<T> {
  try {
    const raw = await readFile(filePath, 'utf-8')
    return JSON.parse(raw) as T
  } catch {
    return fallback
  }
}

function sessionContentFingerprint(session: SessionSummary): string {
  const provider = inferSessionProvider(session)
  return [
    provider,
    session.sessionId,
    session.firstTimestamp,
    session.lastTimestamp,
    session.totalInputTokens,
    session.totalOutputTokens,
  ].join('\u0000')
}

function sessionRecency(session: SessionSummary): number {
  const updated = (session as Partial<SyncedSessionRecord>).updatedAt
  const t1 = updated ? Date.parse(updated) : NaN
  if (!Number.isNaN(t1)) return t1
  const t2 = Date.parse(session.lastTimestamp)
  return Number.isNaN(t2) ? 0 : t2
}

function stripHubReceivedAt(record: SyncedSessionRecord): SyncedSessionRecord {
  const { _hubReceivedAt, ...session } = record as SyncedSessionRecord & { _hubReceivedAt?: string }
  return session
}

function hasNewerRevision(a: SessionSummary, b: SessionSummary): boolean {
  const ar = (a as SessionSummary & { _hubReceivedAt?: string })._hubReceivedAt
  const br = (b as SessionSummary & { _hubReceivedAt?: string })._hubReceivedAt
  return ar && br ? Date.parse(ar) > Date.parse(br) : sessionRecency(a) > sessionRecency(b)
}

// Older mirrors can contain the same Hermes observation under two profile
// names. Match only within one session, with identical accounting evidence;
// occurrence pairing preserves repeated calls under the same profile.
function dedupeHermesProfileAliases<T extends SessionSummary>(session: T): T {
  if (!session.turns?.length || inferSessionProvider(session) !== 'hermes') return session
  const groups = new Map<string, Array<{ profiles: Set<string>; turn: number; call: number }>>()
  const removed = new Set<string>()
  const turns = session.turns.map(turn => ({ ...turn, assistantCalls: [...turn.assistantCalls] }))
  let changed = false
  for (let ti = 0; ti < turns.length; ti++) {
    const turn = turns[ti]!
    for (let ci = 0; ci < turn.assistantCalls.length; ci++) {
      const call = turn.assistantCalls[ci]!
      if (call.provider !== 'hermes') continue
      const match = /^hermes:([^:]+):(.+)$/.exec(call.deduplicationKey ?? '')
      const timestamp = call.timestamp || turn.timestamp
      if (!match || !Number.isFinite(Date.parse(timestamp))) continue
      const suffix = match[2]!
      if (suffix !== session.sessionId && !new RegExp(`^${session.sessionId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}:obs:\\d+$`).test(suffix)) continue
      const key = JSON.stringify([suffix, timestamp, call.model, call.usage, call.costUSD, call.savingsUSD ?? 0, call.route ?? null, call.supplementaryAccounting ?? false])
      const entries = groups.get(key) ?? []
      const counterpart = entries.find(entry => {
        const prior = turns[entry.turn]!.assistantCalls[entry.call]!
        return !entry.profiles.has(match[1]!)
          && (!prior.hermesBillingChannel || !call.hermesBillingChannel || prior.hermesBillingChannel === call.hermesBillingChannel)
          && (!prior.account || !call.account || prior.account.id === 'unattributed' || call.account.id === 'unattributed' || prior.account.id === call.account.id)
      })
      if (counterpart) {
        const prior = turns[counterpart.turn]!.assistantCalls[counterpart.call]!
        const account = (!prior.account || prior.account.id === 'unattributed') && call.account?.id !== 'unattributed' ? call.account : prior.account
        turns[counterpart.turn]!.assistantCalls[counterpart.call] = { ...prior, ...(account ? { account } : {}), ...(!prior.hermesBillingChannel && call.hermesBillingChannel ? { hermesBillingChannel: call.hermesBillingChannel } : {}) }
        removed.add(`${ti}:${ci}`)
        counterpart.profiles.add(match[1]!)
        changed = true
      } else {
        entries.push({ profiles: new Set([match[1]!]), turn: ti, call: ci })
        groups.set(key, entries)
      }
    }
  }
  if (!changed) return session
  const cleaned = { ...session, turns: turns.map((turn, ti) => ({ ...turn, assistantCalls: turn.assistantCalls.filter((_, ci) => !removed.has(`${ti}:${ci}`)) })).filter(turn => turn.assistantCalls.length) }
  const rebuilt = clipSessionToRange(cleaned as unknown as SyncedSessionRecord, -Infinity, Infinity, true)
  return rebuilt ? { ...rebuilt, firstTimestamp: session.firstTimestamp, lastTimestamp: session.lastTimestamp } as unknown as T : session
}

/** Reconcile snapshots of the same device/provider/session without losing a
 * clipped prefix or a later continuation. Call keys survive hub sanitization. */
function mergeSessionVariants<T extends SessionSummary>(a: T, b: T, strict = false): T {
  const calls = (s: T) => {
    const seen = new Map<string, number>()
    return (s.turns ?? []).flatMap(t => (t.assistantCalls ?? []).map(c => {
      const ts = c.timestamp || t.timestamp
      const base = c.deduplicationKey ? `key:${c.deduplicationKey}\0${ts}` : Number.isFinite(Date.parse(ts))
        ? `fallback:${JSON.stringify([c.provider, c.model, ts])}` : `undated:${JSON.stringify(c)}`
      const occurrence = seen.get(base) ?? 0
      seen.set(base, occurrence + 1)
      return `${base}\0${occurrence}`
    }))
  }
  const ak = calls(a), bk = calls(b), as = new Set(ak), bs = new Set(bk)
  const aContains = bk.every(k => as.has(k)), bContains = ak.every(k => bs.has(k))
  let selected: T
  if (ak.length === 0 || bk.length === 0) {
    if (strict && (ak.length !== bk.length) && ((ak.length === 0 && a.apiCalls > 0) || (bk.length === 0 && b.apiCalls > 0))) throw new Error('Cannot safely merge an aggregate-only session')
    selected = ak.length === bk.length ? (sessionRecency(b) >= sessionRecency(a) ? b : a) : ak.length ? a : b
  } else if (aContains && bContains && a.firstTimestamp === b.firstTimestamp && a.lastTimestamp === b.lastTimestamp) selected = sessionRecency(b) >= sessionRecency(a) ? b : a
  else {
    // Keep the earlier transcript as the anchor. Attach additions to a turn
    // sharing a call, or retain them as their own turn when no overlap exists.
    const [base, extra] = aContains && bContains ? (a.firstTimestamp <= b.firstTimestamp ? [a, b] : [b, a]) : aContains ? [a, b] : bContains ? [b, a] : a.firstTimestamp <= b.firstTimestamp ? [a, b] : [b, a]
    const baseKeys = calls(base), extraKeys = calls(extra)
    const turns = base.turns.map(t => ({ ...t, assistantCalls: [...t.assistantCalls] }))
    const owners = new Map<string, { turn: number; call: number }>()
    let offset = 0
    turns.forEach((t, i) => { t.assistantCalls.forEach((_, j) => owners.set(baseKeys[offset++]!, { turn: i, call: j })) })
    let changed = false
    let metadataChanged = false
    offset = 0
    for (const t of extra.turns) {
      const keys = extraKeys.slice(offset, offset + t.assistantCalls.length)
      offset += t.assistantCalls.length
      const shared = keys.find(k => owners.has(k))
      let index = shared === undefined ? turns.length : owners.get(shared)!.turn
      for (let i = 0; i < keys.length; i++) {
        const owner = owners.get(keys[i]!)
        if (owner) {
          const current = turns[owner.turn]!.assistantCalls[owner.call]!
          const incoming = t.assistantCalls[i]!
          if (hasNewerRevision(extra, base) && JSON.stringify(turns[owner.turn]!.assistantCalls[owner.call]) !== JSON.stringify(t.assistantCalls[i])) {
            turns[owner.turn]!.assistantCalls[owner.call] = incoming
            changed = true
          } else if (current.provider === 'hermes' && incoming.provider === 'hermes' && incoming.hermesBillingChannel &&
              (!current.hermesBillingChannel || current.hermesBillingChannel === incoming.hermesBillingChannel)) {
            const channel = current.hermesBillingChannel ?? incoming.hermesBillingChannel
            const validAccount = incoming.account && ((channel === 'zai' && incoming.account.provider === 'zcode' && /^zcode-[0-9a-f]{12}$/.test(incoming.account.id)) || (channel === 'openai-codex' && incoming.account.provider === 'codex' && /^codex-[0-9a-f]{12}$/.test(incoming.account.id)))
            const enrichAccount = (!current.account?.id || current.account.id === 'unattributed') && validAccount
            if (!current.hermesBillingChannel || enrichAccount) {
              turns[owner.turn]!.assistantCalls[owner.call] = { ...current, hermesBillingChannel: channel, ...(enrichAccount ? { account: incoming.account } : {}) }
              metadataChanged = true
            }
          }
          continue
        }
        if (index === turns.length) turns.push({ ...t, assistantCalls: [] })
        const callIndex = turns[index]!.assistantCalls.length
        turns[index]!.assistantCalls.push(t.assistantCalls[i]!)
        owners.set(keys[i]!, { turn: index, call: callIndex })
        changed = true
      }
    }
    if (!changed) selected = metadataChanged ? { ...base, turns } as T : base
    else if (turns.some(t => t.assistantCalls.some(c => !Number.isFinite(Date.parse(c.timestamp || t.timestamp))))) {
      if (strict) throw new Error('Cannot safely merge undated session calls')
      selected = base
    } else {
      turns.sort((x, y) => x.timestamp.localeCompare(y.timestamp))
      const latest = sessionRecency(b) >= sessionRecency(a) ? b : a
      const account = [latest.account, base.account, a.account, b.account].find(v => v?.id && v.id !== 'unattributed')
      const combined = { ...latest, ...(account ? { account } : {}), turns }
      const rebuilt = clipSessionToRange(combined as unknown as SyncedSessionRecord, -Infinity, Infinity, true)
      selected = (rebuilt ? { ...rebuilt, firstTimestamp: a.firstTimestamp < b.firstTimestamp ? a.firstTimestamp : b.firstTimestamp, lastTimestamp: a.lastTimestamp > b.lastTimestamp ? a.lastTimestamp : b.lastTimestamp } : base) as T
    }
  }
  const named = [a.account, b.account].find(v => v?.id && v.id !== 'unattributed')
  if ((!selected.account?.id || selected.account.id === 'unattributed') && named) {
    selected = { ...selected, account: named }
  }
  const receivedA = (a as T & { _hubReceivedAt?: string })._hubReceivedAt
  const receivedB = (b as T & { _hubReceivedAt?: string })._hubReceivedAt
  const received = [receivedA, receivedB].filter((x): x is string => !!x).sort().at(-1)
  return dedupeHermesProfileAliases(received ? { ...selected, _hubReceivedAt: received } : selected)
}

// A Claude transcript copied to a second machine can keep growing there.
// Only collapse a strict, fully evidenced prefix. Matching session IDs or
// similar token totals alone cannot prove that the copies share requests.
function matchesClaudeTranscript(short: SessionSummary, long: SessionSummary, exact: boolean): boolean {
  const left = short.turns.flatMap(t => t.assistantCalls)
  const right = long.turns.flatMap(t => t.assistantCalls)
  if (!left.length || short.firstTimestamp !== long.firstTimestamp) return false
  if (exact ? left.length !== right.length : left.length >= right.length) return false
  const known = (id?: string) => id && id !== 'unattributed' && !id.startsWith('harness:') ? id : undefined
  // A full replica may serialize concurrent turns in a different order.
  // A shorter transcript, in contrast, must be an actual ordered prefix.
  const byId = exact ? new Map(right.map(call => [call.deduplicationKey, call])) : null
  const keys = new Set<string>()
  for (let i = 0; i < left.length; i++) {
    const a = left[i]!
    const b = byId ? byId.get(a.deduplicationKey) : right[i]
    if (!b) return false
    const ownerA = known((a.account ?? short.account)?.id), ownerB = known((b.account ?? long.account)?.id)
    if (ownerA && ownerB && ownerA !== ownerB) return false
    if (!a.deduplicationKey || keys.has(a.deduplicationKey) || a.deduplicationKey !== b.deduplicationKey ||
      !a.timestamp || a.timestamp !== b.timestamp || a.provider !== 'claude' || b.provider !== 'claude' ||
      a.model !== b.model || a.costUSD !== b.costUSD || a.speed !== b.speed ||
      behavioralCallWeight(a) !== behavioralCallWeight(b) || a.cacheCreationOneHourTokens !== b.cacheCreationOneHourTokens) return false
    keys.add(a.deduplicationKey)
    for (const field of ['inputTokens', 'outputTokens', 'reasoningTokens', 'cachedInputTokens',
      'cacheCreationInputTokens', 'cacheReadInputTokens', 'webSearchRequests'] as const) {
      if (a.usage[field] !== b.usage[field]) return false
    }
  }
  return true
}

/**
 * Deduplicate sessions across devices:
 * - Primary key: (deviceId, provider, sessionId)
 * - Cross-device duplicate copy detection: identical (provider, sessionId, firstTimestamp, lastTimestamp, totalInputTokens, totalOutputTokens)
 *   keeps preferredDeviceId (if specified) or newest updatedAt/lastTimestamp.
 * - Linked Claude devices also verify individual requests. Keep the complete
 *   transcript when the other machine only has a strict prefix.
 */
export function dedupeCrossDeviceSessions<T extends SessionSummary>(
  sessions: T[],
  preferredDeviceId?: string,
  linkedDevices?: readonly string[],
): { sessions: T[]; dedupedCount: number; crossDeviceDuplicates: T[] } {
  // Pass 1: dedupe exact (deviceId, provider, sessionId)
  const byPrimaryKey = new Map<string, T>()
  let dedupedCount = 0

  for (const s of sessions) {
    const devId = s.device?.id ?? 'local'
    const provider = inferSessionProvider(s)
    const pk = `${devId}\u0000${provider}\u0000${s.sessionId}`
    const existing = byPrimaryKey.get(pk)
    if (!existing) {
      byPrimaryKey.set(pk, s)
    } else {
      dedupedCount += 1
      byPrimaryKey.set(pk, mergeSessionVariants(existing, s))
    }
  }

  // Pass 2: dedupe cross-device copied transcripts with identical content fingerprint
  const byFingerprint = new Map<string, T>()
  const crossDeviceDuplicates: T[] = []
  for (const s of byPrimaryKey.values()) {
    const fp = sessionContentFingerprint(s)
    const existing = byFingerprint.get(fp)
    if (!existing) {
      byFingerprint.set(fp, s)
      continue
    }
    if (linkedDevices?.includes(s.device?.id ?? '') && linkedDevices.includes(existing.device?.id ?? '') &&
        inferSessionProvider(s) === 'claude' && !matchesClaudeTranscript(existing, s, true)) {
      byFingerprint.set(fp + '\0' + s.device?.id, s)
      continue
    }
    dedupedCount += 1
    const existingIsPreferred = preferredDeviceId !== undefined && existing.device?.id === preferredDeviceId
    const incomingIsPreferred = preferredDeviceId !== undefined && s.device?.id === preferredDeviceId
    if (incomingIsPreferred && !existingIsPreferred) {
      crossDeviceDuplicates.push(existing)
      byFingerprint.set(fp, s)
    } else if (!existingIsPreferred && sessionRecency(s) > sessionRecency(existing)) {
      crossDeviceDuplicates.push(existing)
      byFingerprint.set(fp, s)
    } else crossDeviceDuplicates.push(s)
  }

  if (linkedDevices?.length) {
    const seen = new Map<string, Array<[string, T]>>()
    for (const [id, s] of byFingerprint) {
      if (!s.sessionId || !s.device || !linkedDevices.includes(s.device.id) || inferSessionProvider(s) !== 'claude') continue
      const peers = seen.get(s.sessionId) ?? []
      if (peers.some(([, prior]) => matchesClaudeTranscript(s, prior, false))) {
        byFingerprint.delete(id)
        crossDeviceDuplicates.push(s)
        dedupedCount++
        continue
      }
      for (let i = peers.length - 1; i >= 0; i--) {
        const [priorKey, prior] = peers[i]!
        if (!matchesClaudeTranscript(prior, s, false)) continue
        byFingerprint.delete(priorKey)
        crossDeviceDuplicates.push(prior)
        dedupedCount++
        peers.splice(i, 1)
      }
      peers.push([id, s])
      seen.set(s.sessionId, peers)
    }
  }
  return { sessions: [...byFingerprint.values()], dedupedCount, crossDeviceDuplicates }
}

const ALL_CATEGORIES: readonly TaskCategory[] = [
  'coding',
  'debugging',
  'feature',
  'refactoring',
  'testing',
  'exploration',
  'planning',
  'delegation',
  'git',
  'build/deploy',
  'conversation',
  'brainstorming',
  'general',
]

/**
 * Clip a synced session to [startMs, endMs] at the API-call level so sessions
 * spanning across day/month boundaries only contribute in-range calls, tokens,
 * and costs (matching local parser.ts slicing semantics).
 */
export function clipSessionToRange(
  session: SyncedSessionRecord,
  startMs: number,
  endMs: number,
  forceRecompute = false,
): SyncedSessionRecord | null {
  if (!session.turns || session.turns.length === 0) {
    const firstMs = Date.parse(session.firstTimestamp)
    const lastMs = Date.parse(session.lastTimestamp)
    if (!Number.isNaN(lastMs) && lastMs < startMs) return null
    if (!Number.isNaN(firstMs) && firstMs > endMs) return null
    return session
  }

  let totalCallsBefore = 0
  let totalCallsAfter = 0
  const survivingTurns: ClassifiedTurn[] = []

  for (const turn of session.turns) {
    totalCallsBefore += turn.assistantCalls.length
    const turnMs = Date.parse(turn.timestamp)
    const keptCalls = turn.assistantCalls.filter(call => {
      const callMs = Date.parse(call.timestamp)
      if (!Number.isNaN(callMs)) {
        return callMs >= startMs && callMs <= endMs
      }
      return !Number.isNaN(turnMs) && turnMs >= startMs && turnMs <= endMs
    })
    if (keptCalls.length === 0) continue
    totalCallsAfter += keptCalls.length
    const reanchoredTimestamp =
      !Number.isNaN(turnMs) && turnMs < startMs && keptCalls[0]?.timestamp
        ? keptCalls[0].timestamp
        : turn.timestamp
    survivingTurns.push(
      keptCalls.length === turn.assistantCalls.length && reanchoredTimestamp === turn.timestamp
        ? turn
        : { ...turn, timestamp: reanchoredTimestamp, assistantCalls: keptCalls },
    )
  }

  if (survivingTurns.length === 0) return null
  if (!forceRecompute && totalCallsBefore > 0 && totalCallsAfter === totalCallsBefore && survivingTurns.length === session.turns.length) {
    return session
  }

  let firstTimestamp = ''
  let lastTimestamp = ''
  let totalCostUSD = 0
  let totalSavingsUSD = 0
  let totalEstimatedCostUSD = 0
  let totalInputTokens = 0
  let totalOutputTokens = 0
  let totalReasoningTokens = 0
  let totalCacheReadTokens = 0
  let totalCacheWriteTokens = 0
  let apiCalls = 0

  const modelBreakdown: SessionSummary['modelBreakdown'] = {}
  const toolBreakdown: SessionSummary['toolBreakdown'] = {}
  const mcpBreakdown: SessionSummary['mcpBreakdown'] = {}
  const bashBreakdown: SessionSummary['bashBreakdown'] = {}
  const skillBreakdown: SessionSummary['skillBreakdown'] = {}
  const subagentBreakdown: SessionSummary['subagentBreakdown'] = {}
  const categoryBreakdown = {} as SessionSummary['categoryBreakdown']
  for (const cat of ALL_CATEGORIES) {
    categoryBreakdown[cat] = { turns: 0, costUSD: 0, savingsUSD: 0, retries: 0, editTurns: 0, oneShotTurns: 0 }
  }

  for (const turn of survivingTurns) {
    const behavioralTurn = isBehavioralTurn(turn)
    const editTurns = behavioralTurn && turn.hasEdits ? 1 : 0
    const oneShotTurns = behavioralTurn && turn.hasEdits && turn.retries === 0 ? 1 : 0
    let turnCost = 0
    let turnSavings = 0
    const turnSkills = new Set<string>()

    for (const call of turn.assistantCalls) {
      const ts = call.timestamp || turn.timestamp
      if (ts) {
        if (!firstTimestamp || ts < firstTimestamp) firstTimestamp = ts
        if (!lastTimestamp || ts > lastTimestamp) lastTimestamp = ts
      }
      const weight = behavioralCallWeight(call)
      const savings = call.savingsUSD ?? 0
      totalCostUSD += call.costUSD
      totalSavingsUSD += savings
      if (call.estimatedCostUSD) totalEstimatedCostUSD += call.estimatedCostUSD
      else if (call.isEstimated) totalEstimatedCostUSD += call.costUSD
      totalInputTokens += call.usage.inputTokens
      totalOutputTokens += call.usage.outputTokens
      totalReasoningTokens += call.usage.reasoningTokens
      totalCacheReadTokens += call.usage.cacheReadInputTokens
      totalCacheWriteTokens += call.usage.cacheCreationInputTokens
      apiCalls += weight
      turnCost += call.costUSD
      turnSavings += savings

      const mKey = modelRowKey(call.model, call.route)
      const m = modelBreakdown[mKey] ?? {
        calls: 0,
        costUSD: 0,
        savingsUSD: 0,
        tokens: {
          inputTokens: 0,
          outputTokens: 0,
          cacheCreationInputTokens: 0,
          cacheReadInputTokens: 0,
          cachedInputTokens: 0,
          reasoningTokens: 0,
          webSearchRequests: 0,
        },
      }
      m.calls += weight
      m.costUSD += call.costUSD
      m.savingsUSD += savings
      m.tokens.inputTokens += call.usage.inputTokens
      m.tokens.outputTokens += call.usage.outputTokens
      m.tokens.cacheCreationInputTokens += call.usage.cacheCreationInputTokens
      m.tokens.cacheReadInputTokens += call.usage.cacheReadInputTokens
      m.tokens.cachedInputTokens += call.usage.cachedInputTokens
      m.tokens.reasoningTokens += call.usage.reasoningTokens
      m.tokens.webSearchRequests += call.usage.webSearchRequests
      modelBreakdown[mKey] = m

      for (const tool of call.tools) {
        toolBreakdown[tool] = { calls: (toolBreakdown[tool]?.calls ?? 0) + 1 }
      }
      for (const mcp of call.mcpTools) {
        mcpBreakdown[mcp] = { calls: (mcpBreakdown[mcp]?.calls ?? 0) + 1 }
      }
      for (const sk of call.skills) {
        turnSkills.add(sk)
      }
      for (const sa of call.subagentTypes) {
        const sub = subagentBreakdown[sa] ?? { calls: 0, costUSD: 0, savingsUSD: 0 }
        sub.calls += weight
        sub.costUSD += call.costUSD
        sub.savingsUSD += savings
        subagentBreakdown[sa] = sub
      }
    }

    const cat = categoryBreakdown[turn.category] ?? categoryBreakdown.general
    if (behavioralTurn) cat.turns += 1
    cat.costUSD += turnCost
    cat.savingsUSD += turnSavings
    cat.retries += turn.retries
    cat.editTurns += editTurns
    cat.oneShotTurns += oneShotTurns

    for (const sk of turnSkills) {
      const entry = skillBreakdown[sk] ?? { turns: 0, costUSD: 0, savingsUSD: 0, editTurns: 0, oneShotTurns: 0 }
      if (behavioralTurn) entry.turns += 1
      entry.costUSD += turnCost
      entry.savingsUSD += turnSavings
      entry.editTurns += editTurns
      entry.oneShotTurns += oneShotTurns
      skillBreakdown[sk] = entry
    }
  }

  return {
    ...session,
    firstTimestamp: firstTimestamp || session.firstTimestamp,
    lastTimestamp: lastTimestamp || session.lastTimestamp,
    totalCostUSD,
    totalSavingsUSD,
    ...(totalEstimatedCostUSD > 0 ? { totalEstimatedCostUSD } : {}),
    totalInputTokens,
    totalOutputTokens,
    totalReasoningTokens,
    totalCacheReadTokens,
    totalCacheWriteTokens,
    apiCalls,
    turns: survivingTurns,
    modelBreakdown,
    toolBreakdown,
    mcpBreakdown,
    bashBreakdown,
    categoryBreakdown,
    skillBreakdown,
    subagentBreakdown,
  }
}

type AccountEvidence = { device: string; provider: string; account: string }
let accountEvidenceMemo: { key: string; fingerprint: string; evidence: AccountEvidence[] } | null = null
let rangedSessionsMemo: { key: string; fingerprint: string; sessions: SyncedSessionRecord[] } | null = null
const RANGED_SESSIONS_MEMO_MAX_BYTES = 48 * 1024 * 1024

export function clearMirrorSessionMemo(): void {
  accountEvidenceMemo = null
  rangedSessionsMemo = null
}

export class MirrorStore {
  readonly rootDir: string
  private writeChains = new Map<string, Promise<unknown>>()
  private sessionIndexes = new Map<string, { signature: string; months: Map<string, Set<string>> }>()

  constructor(rootDir = join(getCodeburnCacheDir(), 'mirrors')) {
    this.rootDir = rootDir
  }

  private withLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.writeChains.get(key) ?? Promise.resolve()
    const next = prev.then(() => fn())
    this.writeChains.set(key, next.catch(() => undefined))
    return next
  }

  withDevicePushLock<T>(deviceId: string, fn: () => Promise<T>): Promise<T> {
    return this.withLock(`push:${validateDeviceId(deviceId)}`, fn)
  }

  private deviceDir(deviceId: string): string {
    return join(this.rootDir, validateDeviceId(deviceId))
  }

  private metaPath(): string {
    return join(this.rootDir, 'devices-meta.json')
  }

  async readDevicesMeta(onIncomplete?: () => void): Promise<DevicesMeta> {
    const fallback: DevicesMeta = { version: 1, updatedAt: new Date(0).toISOString(), devices: {}, cursors: {} }
    try {
      const value = JSON.parse(await readFile(this.metaPath(), 'utf8')) as DevicesMeta
      if (!value || typeof value !== 'object' || !value.devices || typeof value.devices !== 'object') throw new Error('Invalid devices metadata')
      return value
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') onIncomplete?.()
      return fallback
    }
  }

  async upsertDeviceMeta(reg: DeviceRegistration, cursor?: string): Promise<DevicesMeta> {
    return this.withLock('__meta__', async () => {
      const id = validateDeviceId(reg.id)
      const meta = await this.readDevicesMeta()
      const existing = meta.devices[id]
      meta.devices[id] = {
        ...existing,
        ...reg,
        id,
        registeredAt: existing?.registeredAt ?? reg.registeredAt,
        lastSyncAt: reg.lastSyncAt ?? existing?.lastSyncAt ?? new Date().toISOString(),
      }
      if (cursor !== undefined) {
        meta.cursors[id] = cursor
      }
      meta.updatedAt = new Date().toISOString()
      await atomicWriteJson(this.metaPath(), meta)
      return meta
    })
  }

  async setCursor(deviceId: string, cursor: string): Promise<void> {
    await this.withLock('__meta__', async () => {
      const id = validateDeviceId(deviceId)
      const meta = await this.readDevicesMeta()
      meta.cursors[id] = cursor
      meta.updatedAt = new Date().toISOString()
      await atomicWriteJson(this.metaPath(), meta)
    })
  }

  async listDeviceIds(onIncomplete?: () => void): Promise<string[]> {
    try {
      const entries = await readdir(this.rootDir, { withFileTypes: true })
      return entries
        .filter(e => e.isDirectory() && SAFE_DEVICE_ID_RE.test(e.name))
        .map(e => e.name)
        .sort()
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') onIncomplete?.()
      return []
    }
  }

  /** Upsert sessions partitioned by (deviceId, YYYY-MM), sanitizing outbound fields and keeping newer updatedAt. */
  async upsertSessions(deviceId: string, sessions: SyncedSessionRecord[], receivedAt?: string): Promise<number> {
    const id = validateDeviceId(deviceId)
    if (sessions.length === 0) return 0
    return this.withLock(`sessions:${id}`, async () => {
      const sessionsDir = join(this.deviceDir(id), 'sessions')
      await ensurePrivateDir(sessionsDir)
      const incoming = sessions.map(raw => {
        const clean = dedupeHermesProfileAliases(sanitizeOutboundSession(raw))
        return receivedAt ? { ...clean, _hubReceivedAt: receivedAt } as SyncedSessionRecord : clean
      })
      const touched = new Set(incoming.map(s => `${inferSessionProvider(s)}\0${s.sessionId}`))
      const records = new Map<string, SyncedSessionRecord>()
      const shards = new Map<string, SyncedSessionRecord[]>()
      const shardNames = async () => (await readdir(sessionsDir)).filter(name => /^\d{4}-\d{2}\.json$/.test(name)).sort()
      const fileStamp = async (name: string) => {
        const s = await stat(join(sessionsDir, name))
        return `${name}:${s.ino}:${s.size}:${s.mtimeMs}:${s.ctimeMs}`
      }
      const snapshot = async () => {
        const names = await shardNames()
        const stamps = await Promise.all(names.map(fileStamp))
        return new Map(names.map((name, i) => [name, stamps[i]!]))
      }
      const signature = (stamps: Map<string, string>) => [...stamps.values()].sort().join('|')
      const readShard = async (month: string): Promise<SyncedSessionRecord[]> => {
        const cached = shards.get(month)
        if (cached) return cached
        const name = `${month}.json`
        // Never replace a damaged existing shard with an empty fallback.
        const rows = JSON.parse(await readFile(join(sessionsDir, name), 'utf8')) as SyncedSessionRecord[]
        if (!Array.isArray(rows)) throw new Error(`Invalid session shard: ${name}`)
        shards.set(month, rows)
        return rows
      }
      const expectedStamps = await snapshot(), names = [...expectedStamps.keys()], stamp = signature(expectedStamps)
      let index = this.sessionIndexes.get(id)
      if (!index || index.signature !== stamp) {
        const months = new Map<string, Set<string>>()
        for (const name of names) {
          const month = name.slice(0, -5)
          // Build only the compact index; release each decoded shard afterward.
          const rows = await readShard(month)
          for (const row of rows) {
            const key = `${inferSessionProvider(row)}\0${row.sessionId}`
            const found = months.get(key) ?? new Set<string>()
            found.add(month); months.set(key, found)
          }
          shards.delete(month)
        }
        index = { signature: stamp, months }
        this.sessionIndexes.set(id, index)
      }
      const relevantMonths = new Set<string>()
      for (const key of touched) for (const month of index.months.get(key) ?? []) relevantMonths.add(month)
      for (const month of relevantMonths) {
        const rows = await readShard(month)
        for (const row of rows) {
          const key = `${inferSessionProvider(row)}\0${row.sessionId}`
          if (!touched.has(key)) continue
          const old = records.get(key)
          records.set(key, old ? mergeSessionVariants(old, row, true) : row)
        }
      }
      for (const row of incoming) {
        const key = `${inferSessionProvider(row)}\0${row.sessionId}`
        const old = records.get(key)
        records.set(key, old ? mergeSessionVariants(old, row, true) : row)
      }
      const byMonth = new Map<string, SyncedSessionRecord[]>()
      for (const row of records.values()) {
        const month = monthKeyFromTimestamp(row.firstTimestamp || row.lastTimestamp)
        const bucket = byMonth.get(month) ?? []
        bucket.push(receivedAt ? { ...row, _hubReceivedAt: receivedAt } as SyncedSessionRecord : row)
        byMonth.set(month, bucket)
      }
      const publishedRows = new Map<string, SyncedSessionRecord[]>()
      let upserted = 0
      for (const [month, incoming] of byMonth.entries()) {
        const filePath = join(sessionsDir, `${month}.json`)
        const existing = names.includes(`${month}.json`) ? await readShard(month) : []
        const map = new Map<string, SyncedSessionRecord>()
        for (const s of existing) {
          map.set(`${inferSessionProvider(s)}\u0000${s.sessionId}`, s)
        }
        for (const s of incoming) {
          const key = `${inferSessionProvider(s)}\u0000${s.sessionId}`
          const prev = map.get(key)
          map.set(key, prev ? mergeSessionVariants(prev, s, true) : s)
          upserted += 1
        }
        const merged = [...map.values()].sort((a, b) => a.firstTimestamp.localeCompare(b.firstTimestamp))
        if (signature(await snapshot()) !== signature(expectedStamps)) {
          this.sessionIndexes.delete(id)
          throw new Error('Session shards changed during sync; retry')
        }
        await atomicWriteJson(filePath, merged)
        publishedRows.set(`${month}.json`, merged)
        expectedStamps.set(`${month}.json`, await fileStamp(`${month}.json`))
        for (const row of existing) index.months.get(`${inferSessionProvider(row)}\0${row.sessionId}`)?.delete(month)
        for (const row of merged) {
          const key = `${inferSessionProvider(row)}\0${row.sessionId}`
          const found = index.months.get(key) ?? new Set<string>()
          found.add(month); index.months.set(key, found)
        }
      }
      const finalStamps = await snapshot()
      if (signature(finalStamps) === signature(expectedStamps)) index.signature = signature(finalStamps)
      else this.sessionIndexes.delete(id)
      // Populate the shared location index as part of background mirror publication.
      // An unavailable or damaged index never prevents the authoritative write.
      const finalNames = (await shardNames())
      indexedMirrorRecords(this.rootDir, id, finalNames, null, Infinity, -Infinity, publishedRows)
      return upserted
    })
  }

  async readSessions(
    deviceIds?: string[],
    range?: DateRange,
    onIncomplete?: () => void,
    provider?: string,
  ): Promise<SyncedSessionRecord[]> {
    const targets = deviceIds ?? (await this.listDeviceIds())
    const results: SyncedSessionRecord[] = []
    const memoKey = range ? JSON.stringify([this.rootDir, targets, range.start.getTime(), range.end.getTime(), provider]) : null
    const snapshot = memoKey ? await this.sessionSourceSnapshot(targets) : null
    if (memoKey && snapshot && rangedSessionsMemo?.key === memoKey && rangedSessionsMemo.fingerprint === snapshot.fingerprint) {
      const copy = structuredClone(rangedSessionsMemo.sessions)
      const after = await this.sessionSourceSnapshot(targets)
      if (after?.fingerprint === snapshot.fingerprint) return copy
    }
    let complete = true
    const startMs = range ? range.start.getTime() : -Infinity
    const endMs = range ? range.end.getTime() : Infinity
    // Do NOT skip files with `month < minMonth`: a session partitioned by its
    // `firstTimestamp` in an earlier month can still have calls extending into
    // `range`. Skipping `month > maxMonth` remains safe because a session
    // starting after `range.end` cannot overlap `range`.
    const maxMonth = range ? monthKeyFromTimestamp(range.end.toISOString()) : null

    for (const rawId of targets) {
      let id: string
      try {
        id = validateDeviceId(rawId)
      } catch {
        continue
      }
      const sessionsDir = join(this.deviceDir(id), 'sessions')
      let files: string[]
      try { files = await readdir(sessionsDir) } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
          complete = false
          onIncomplete?.()
        }
        files = []
      }
      const grouped = new Map<string, SyncedSessionRecord>()
      const names = files.filter(name => name.endsWith('.json') && MONTH_KEY_RE.test(name.slice(0, -5)))
      const indexed = range ? indexedMirrorRecords(this.rootDir, id, names, maxMonth, startMs, endMs, undefined, provider) : null
      if (indexed) {
        for (const record of indexed) {
          const key = `${inferSessionProvider(record)}\0${record.sessionId}`
          const prior = grouped.get(key)
          grouped.set(key, prior ? mergeSessionVariants(prior, record) : record)
        }
      } else for (const name of names) {
        const month = name.slice(0, -5)
        if (maxMonth && month > maxMonth) continue
        let records: SyncedSessionRecord[]
        try {
          const value: unknown = JSON.parse(await readFile(join(sessionsDir, name), 'utf8'))
          if (!Array.isArray(value)) throw new Error('Invalid session shard')
          records = value as SyncedSessionRecord[]
        } catch {
          complete = false
          onIncomplete?.()
          records = []
        }
        for (const record of records) {
          const key = `${inferSessionProvider(record)}\0${record.sessionId}`
          const prior = grouped.get(key)
          grouped.set(key, prior ? mergeSessionVariants(prior, record) : record)
        }
      }
      for (const record of grouped.values()) {
          const s = dedupeHermesProfileAliases(stripHubReceivedAt(record))
          if (range) {
            const firstMs = Date.parse(s.firstTimestamp)
            const lastMs = Date.parse(s.lastTimestamp)
            if (!Number.isNaN(lastMs) && lastMs < startMs) continue
            if (!Number.isNaN(firstMs) && firstMs > endMs) continue
            const clipped = clipSessionToRange(s, startMs, endMs)
            if (clipped && (!provider || inferSessionProvider(clipped) === provider)) results.push(clipped)
          } else if (!provider || inferSessionProvider(s) === provider) {
            results.push(s)
          }
      }
    }
    if (memoKey && snapshot && complete && snapshot.bytes <= RANGED_SESSIONS_MEMO_MAX_BYTES) {
      const after = await this.sessionSourceSnapshot(targets)
      if (after && after.fingerprint === snapshot.fingerprint) {
        rangedSessionsMemo = { key: memoKey, fingerprint: snapshot.fingerprint, sessions: structuredClone(results) }
      }
    }
    return results
  }

  /** Reuse only the merged account evidence needed by single-account policy. */
  async readSessionAccountEvidence(deviceIds: string[]): Promise<AccountEvidence[]> {
    const key = JSON.stringify([this.rootDir, deviceIds])
    const snapshot = await this.sessionSourceSnapshot(deviceIds)
    const fingerprint = snapshot?.fingerprint ?? null
    if (fingerprint !== null && accountEvidenceMemo?.key === key && accountEvidenceMemo.fingerprint === fingerprint) {
      return accountEvidenceMemo.evidence
    }
    let complete = true
    const sessions = await this.readSessions(deviceIds, undefined, () => { complete = false })
    const unique = new Map<string, AccountEvidence>()
    for (const session of sessions) {
      const device = session.device?.id
      const account = session.account?.id
      if (!device || !account) continue
      const inferred = inferSessionProvider(session)
      const provider = inferred === 'unknown' ? (session.account?.provider || inferred) : inferred
      const item = { device, provider, account }
      unique.set(JSON.stringify(item), item)
    }
    const evidence = [...unique.values()]
    if (complete && fingerprint !== null && fingerprint === (await this.sessionSourceSnapshot(deviceIds))?.fingerprint && evidence.length <= 10_000) {
      accountEvidenceMemo = { key, fingerprint, evidence }
    }
    return evidence
  }

  private async sessionSourceSnapshot(deviceIds: string[]): Promise<{ fingerprint: string; bytes: number } | null> {
    try {
      const parts: string[] = []
      let bytes = 0
      for (const id of deviceIds) {
        const dir = join(this.deviceDir(id), 'sessions')
        let names: string[]
        try { names = await readdir(dir) } catch (err) {
          if ((err as NodeJS.ErrnoException).code === 'ENOENT') { parts.push(`${id}:absent`); continue }
          throw err
        }
        for (const name of names.filter(n => /^\d{4}-\d{2}\.json$/.test(n)).sort()) {
          const s = await stat(join(dir, name))
          bytes += s.size
          parts.push(`${id}\0${name}\0${s.dev}:${s.ino}:${s.size}:${s.mtimeMs}:${s.ctimeMs}`)
        }
      }
      return { fingerprint: parts.join('\n'), bytes }
    } catch { return null }
  }

  async readSessionsByMonth(deviceId: string, sinceCursor?: string): Promise<Record<string, SyncedSessionRecord[]>> {
    const id = validateDeviceId(deviceId)
    const sessionsDir = join(this.deviceDir(id), 'sessions')
    const files = await readdir(sessionsDir).catch(() => [])
    const out: Record<string, SyncedSessionRecord[]> = {}
    const sinceMs = sinceCursor ? Date.parse(sinceCursor) : NaN
    const grouped = new Map<string, SyncedSessionRecord>()

    for (const name of files) {
      if (!name.endsWith('.json')) continue
      const month = name.slice(0, -5)
      if (!MONTH_KEY_RE.test(month)) continue
      const records = await readJsonOrDefault<SyncedSessionRecord[]>(join(sessionsDir, name), [])
      for (const row of records) {
        const key = `${inferSessionProvider(row)}\0${row.sessionId}`
        const prior = grouped.get(key)
        grouped.set(key, prior ? mergeSessionVariants(prior, row) : row)
      }
    }
    for (const row of grouped.values()) {
      const received = (row as SyncedSessionRecord & { _hubReceivedAt?: string })._hubReceivedAt
      if (!Number.isNaN(sinceMs) && (received ? Date.parse(received) : sessionRecency(row)) <= sinceMs) continue
      const month = monthKeyFromTimestamp(row.firstTimestamp || row.lastTimestamp)
      ;(out[month] ??= []).push(dedupeHermesProfileAliases(stripHubReceivedAt(row)))
    }
    return out
  }

  async upsertDailyEntries(deviceId: string, entries: DailyEntry[]): Promise<number> {
    const id = validateDeviceId(deviceId)
    if (entries.length === 0) return 0
    return this.withLock(`daily:${id}`, async () => {
      const filePath = join(this.deviceDir(id), 'daily.json')
      const existing = await readJsonOrDefault<DailyEntry[]>(filePath, [])
      const byDate = new Map(existing.map(d => [d.date, d]))
      let count = 0
      for (const raw of entries) {
        const entry = sanitizeDailyEntry(raw)
        if (!entry) continue
        const previous = byDate.get(entry.date)
        const unresolved = entry.byAccount?.unattributed?.providers?.hermes
        const verified = previous?.byAccount && Object.entries(previous.byAccount).some(([account, slice]) => account !== 'unattributed' && !!slice.providers?.hermes)
        const normalize = (day: DailyEntry): DailyEntry => ({ ...day, providers: { ...day.providers, hermes: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, ...day.providers.hermes } } })
        const mergedEntry = unresolved && verified && previous
          ? { ...reconcileProviderAccountDays([normalize(entry)], [normalize(previous)], 'hermes')[0]!, providers: entry.providers }
          : entry
        byDate.set(entry.date, mergedEntry)
        count += 1
      }
      const merged = [...byDate.values()].sort((a, b) => a.date.localeCompare(b.date))
      await atomicWriteJson(filePath, merged)
      return count
    })
  }

  async readDailyEntries(deviceId: string, startDate?: string, endDate?: string): Promise<DailyEntry[]> {
    const id = validateDeviceId(deviceId)
    const filePath = join(this.deviceDir(id), 'daily.json')
    const entries = await readJsonOrDefault<DailyEntry[]>(filePath, [])
    return entries.filter(d => {
      if (startDate && d.date < startDate) return false
      if (endDate && d.date > endDate) return false
      return true
    })
  }

  async upsertYieldRecords(deviceId: string, records: YieldSessionRecord[]): Promise<number> {
    const id = validateDeviceId(deviceId)
    if (records.length === 0) return 0
    return this.withLock(`yield:${id}`, async () => {
      const filePath = join(this.deviceDir(id), 'yield.json')
      const existing = await readJsonOrDefault<YieldSessionRecord[]>(filePath, [])
      const byKey = new Map(existing.map(r => [`${r.provider}\u0000${r.sessionId}`, r]))
      let count = 0
      for (const raw of records) {
        const r = sanitizeYieldRecord(raw, id)
        if (!r) continue
        const key = `${r.provider}\u0000${r.sessionId}`
        const prev = byKey.get(key)
        if (!prev || Date.parse(r.updatedAt) >= Date.parse(prev.updatedAt)) {
          byKey.set(key, r)
        }
        count += 1
      }
      const merged = [...byKey.values()].sort((a, b) => a.date.localeCompare(b.date))
      await atomicWriteJson(filePath, merged)
      return count
    })
  }

  async readYieldRecords(deviceIds?: string[]): Promise<YieldSessionRecord[]> {
    const targets = deviceIds ?? (await this.listDeviceIds())
    const out: YieldSessionRecord[] = []
    for (const rawId of targets) {
      let id: string
      try {
        id = validateDeviceId(rawId)
      } catch {
        continue
      }
      const records = await readJsonOrDefault<YieldSessionRecord[]>(join(this.deviceDir(id), 'yield.json'), [])
      out.push(...records)
    }
    return out
  }

  async writeOptimizeFindings(deviceId: string, findings: OptimizeFindingRecord[]): Promise<void> {
    const id = validateDeviceId(deviceId)
    await this.withLock(`optimize:${id}`, async () => {
      const filePath = join(this.deviceDir(id), 'optimize.json')
      const clean = findings
        .map(f => sanitizeOptimizeFinding(f, { id, name: f.device?.name || id }))
        .filter((f): f is OptimizeFindingRecord => f !== null)
      await atomicWriteJson(filePath, clean)
    })
  }

  async readOptimizeFindings(deviceIds?: string[]): Promise<OptimizeFindingRecord[]> {
    const targets = deviceIds ?? (await this.listDeviceIds())
    const out: OptimizeFindingRecord[] = []
    for (const rawId of targets) {
      let id: string
      try {
        id = validateDeviceId(rawId)
      } catch {
        continue
      }
      const findings = await readJsonOrDefault<OptimizeFindingRecord[]>(join(this.deviceDir(id), 'optimize.json'), [])
      out.push(...findings)
    }
    return out
  }

  async writeQuotaSnapshots(deviceId: string, snapshots: QuotaSnapshotRecord[]): Promise<void> {
    const id = validateDeviceId(deviceId)
    await this.withLock(`quota:${id}`, async () => {
      const filePath = join(this.deviceDir(id), 'quota.json')
      const clean = snapshots
        .map(s => sanitizeQuotaSnapshot(s, { id, name: s.deviceName || id }))
        .filter((s): s is QuotaSnapshotRecord => s !== null)
      const previous = await readJsonOrDefault<QuotaSnapshotRecord[]>(filePath, [])
      const withFallback = clean.map(row => {
        if (row.connection === 'connected' || row.primary || row.details.length) return row
        const healthy = previous.find(p => p.provider === row.provider && p.accountId === row.accountId && (p.primary || p.details.length))
        return healthy ? { ...row, primary: healthy.primary, details: healthy.details, percentUnit: healthy.percentUnit, stale: true } : row
      })
      // An omitted provider was not collected in this round; retain its last sample.
      // An explicit empty list still clears the partition.
      if (clean.length > 0) {
        const present = new Set(clean.map(row => row.provider))
        for (const old of previous) if (!present.has(old.provider)) withFallback.push({ ...old, stale: true })
      }
      await atomicWriteJson(filePath, withFallback)
    })
  }

  async readQuotaSnapshots(deviceIds?: string[]): Promise<QuotaSnapshotRecord[]> {
    const targets = deviceIds ?? (await this.listDeviceIds())
    const out: QuotaSnapshotRecord[] = []
    for (const rawId of targets) {
      let id: string
      try {
        id = validateDeviceId(rawId)
      } catch {
        continue
      }
      const rows = await readJsonOrDefault<QuotaSnapshotRecord[]>(join(this.deviceDir(id), 'quota.json'), [])
      out.push(...rows)
    }
    return out
  }

  async applyRemoteBundle(bundle: RemoteMirrorBundle): Promise<void> {
    const deviceId = validateDeviceId(bundle.device.id)
    const allSessions = Object.values(bundle.sessionsByMonth ?? {}).flat()
    if (allSessions.length > 0) {
      await this.upsertSessions(deviceId, allSessions)
    }
    if (bundle.dailyEntries?.length) {
      await this.upsertDailyEntries(deviceId, bundle.dailyEntries)
    }
    if (bundle.yieldRecords?.length) {
      await this.upsertYieldRecords(deviceId, bundle.yieldRecords)
    }
    if (bundle.optimizeFindings && (bundle.optimizeFindings.length || existsSync(join(this.deviceDir(deviceId), 'optimize.json')))) {
      await this.writeOptimizeFindings(deviceId, bundle.optimizeFindings)
    }
    if (bundle.quotaSnapshots && (bundle.quotaSnapshots.length || existsSync(join(this.deviceDir(deviceId), 'quota.json')))) {
      await this.writeQuotaSnapshots(deviceId, bundle.quotaSnapshots)
    }
    await this.upsertDeviceMeta(
      {
        ...sanitizeDeviceRef(bundle.device, deviceId),
        id: deviceId,
        registeredAt: new Date().toISOString(),
        lastSyncAt: bundle.cursor || new Date().toISOString(),
      },
      bundle.cursor,
    )
  }

  /** Only these inputs affect usage. A heartbeat advances the cursor and
   * refreshes quotas, but only a quota's account identity affects attribution.
   * Return display timestamps separately so a hit still shows the latest sync. */
  async usageRevision(): Promise<{ fingerprint: string; syncTimes: Record<string, string | undefined> } | null> {
    let complete = true
    const failed = () => { complete = false }
    try {
      const [ids, meta] = await Promise.all([this.listDeviceIds(failed), this.readDevicesMeta(failed)])
      if (!complete) return null
      const catalog = Object.entries(meta.devices).map(([id, { lastSyncAt, ...device }]) => [id, device])
      const syncTimes = Object.fromEntries(Object.entries(meta.devices).map(([id, device]) => [id, device.lastSyncAt]))
      const sessions = await this.sessionSourceSnapshot(ids)
      if (!sessions) return null
      const days = await Promise.all(ids.map(async id => {
        const dir = this.deviceDir(id)
        const day = await stat(join(dir, 'daily.json')).catch(missingFile)
        const raw = await readFile(join(dir, 'quota.json'), 'utf8').catch(missingFile)
        const quotas: QuotaSnapshotRecord[] = raw === null ? [] : JSON.parse(raw)
        return [id, day && [day.dev, day.ino, day.size, day.mtimeMs, day.ctimeMs],
          quotas.map(q => [q.deviceId, q.provider, q.accountId])]
      }))
      return { fingerprint: JSON.stringify([catalog, days, sessions.fingerprint]), syncTimes }
    } catch { return null }
  }

  /** Fingerprint committed source files, including atomically replaced existing shards. */
  async sourceFingerprint(): Promise<string | null> {
    try {
      if (!existsSync(this.rootDir)) return ''
      const paths: string[] = []
      const walk = async (dir: string): Promise<void> => {
        for (const entry of await readdir(dir, { withFileTypes: true })) {
          if (entry.name.startsWith('.')) continue
          const path = join(dir, entry.name)
          if (entry.isDirectory()) await walk(path)
          else if (entry.isFile() && entry.name.endsWith('.json')) paths.push(path)
        }
      }
      await walk(this.rootDir)
      paths.sort()
      const parts = await Promise.all(paths.map(async path => {
        const s = await stat(path)
        return `${path}\0${s.dev}:${s.ino}:${s.size}:${s.mtimeMs}:${s.ctimeMs}`
      }))
      return parts.join('\n')
    } catch { return null }
  }

  /** Return latest modification timestamp across mirrors/ for serve.ts cache invalidation. */
  async latestMtimeMs(): Promise<number> {
    if (!existsSync(this.rootDir)) return 0
    let latest = 0
    const metaStat = await stat(this.metaPath()).catch(() => null)
    if (metaStat && metaStat.mtimeMs > latest) latest = metaStat.mtimeMs
    const deviceIds = await this.listDeviceIds()
    for (const id of deviceIds) {
      const devStat = await stat(this.deviceDir(id)).catch(() => null)
      if (devStat && devStat.mtimeMs > latest) latest = devStat.mtimeMs
    }
    return latest
  }
}
