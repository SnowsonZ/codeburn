import os from 'node:os'
import path from 'node:path'

import { readBigModelApiKey } from '../bigmodel-key'
import { reportWidgetDiagnostic, WIDGET_KEYCHAIN_PENDING, WIDGET_QUOTA_AGENTS, type WidgetDiagnostic, type PendingWidgetQuota } from '../widget-snapshot'
import { fetchCodexQuota } from './codex'
import { readSecureFile } from './security'
import type { QuotaProvider, QuotaWindow } from './types'
import { fetchZcodeQuota } from './zcode'

const providers = WIDGET_QUOTA_AGENTS
type Provider = typeof providers[number]
type Result = { quota: QuotaProvider; retryAfterSeconds?: number }
type Options = {
  poll: Record<Provider, (signal: AbortSignal) => Promise<Result>>
  pollAntigravity?: (signal: AbortSignal) => Promise<QuotaProvider>
  antigravitySample?: () => { windows: QuotaWindow[]; updatedAt: string } | undefined
  readBackoff: () => Promise<unknown>
  now: () => number
  timeoutMs: number
  diagnostic?: WidgetDiagnostic
  readKey?: () => Promise<string | null>
  pollZcode?: (signal: AbortSignal, readKey: () => Promise<string | null>) => Promise<Result>
}

const defaults: Options = {
  poll: {
    // Background Codex auth may renew normally, but does not request keychain access.
    // The provider only shares the credential grant; this quota read is new.
    codex: signal => fetchCodexQuota({ signal }),
    zcode: signal => fetchZcodeQuota({ signal, readBigModelApiKey: process.platform === 'darwin' ? readBigModelApiKey : undefined }),
  },
  readBackoff: async () => {
    const state = await readSecureFile(path.join(os.homedir(), '.codeburn', 'quota-backoff.json'), 16 * 1024)
    return state ? JSON.parse(state) : null
  },
  now: Date.now,
  timeoutMs: 90_000,
}

export function createWidgetQuotaReader(options: Partial<Options> = {}): (signal: AbortSignal) => Promise<QuotaProvider[]> {
  const { poll, pollAntigravity, antigravitySample, readBackoff, now, timeoutMs, diagnostic } = { ...defaults, ...options }
  // Only admission/backoff survives a round, never credentials or previous quota
  // values. In particular, an uncancellable native decrypt cannot spawn a second
  // pending dialog or have its late result reused in the next round.
  const inFlight = new Set<Provider>()
  const blockedUntil = new Map<Provider, number>()
  let keyPending = false
  const pendingQuota = (): PendingWidgetQuota => ({ provider: 'zcode', connection: 'stale', primary: null, details: [], planLabel: null, footerLines: [], [WIDGET_KEYCHAIN_PENDING]: true })
  const readKey = async () => {
    keyPending = true
    try { return await (options.readKey ?? readBigModelApiKey)() } finally { keyPending = false }
  }
  return async parent => {
    const attempt = new AbortController()
    const timeout = AbortSignal.timeout(timeoutMs)
    const signal = AbortSignal.any([parent, attempt.signal, timeout])
    let onAbort: (() => void) | undefined
    const cancelled = new Promise<never>((_, reject) => {
      if (signal.aborted) { reject(signal.reason); return }
      onAbort = () => reject(signal.reason)
      signal.addEventListener('abort', onAbort, { once: true })
    })
    try {
      return await Promise.race([cancelled, (async () => {
        signal.throwIfAborted()
        const persisted = await readBackoff().catch(() => null)
        const blocked = persisted !== null && typeof persisted === 'object'
          ? persisted as Partial<Record<Provider, unknown>> : {}
        signal.throwIfAborted()
        const required = Promise.all(providers.map(async id => {
          const stored = blocked[id]
          const until = typeof stored === 'string' ? Date.parse(stored) : NaN
          const pending = inFlight.has(id)
          if (id === 'zcode' && pending && keyPending) return pendingQuota()
          if (pending || (blockedUntil.get(id) ?? 0) > now() || until > now()) {
            reportWidgetDiagnostic(diagnostic, { stage: 'quota', result: pending ? 'in_flight' : 'backoff', provider: id })
            throw new Error('Widget quota provider not ready')
          }
          inFlight.add(id)
          let deferred = false
          try {
            reportWidgetDiagnostic(diagnostic, { stage: 'quota', result: 'started', provider: id })
            let result: Result
            try {
              const request = id === 'zcode' && (options.pollZcode || options.readKey || (!options.poll && process.platform === 'darwin'))
                ? (options.pollZcode ?? ((signal, readKey) => fetchZcodeQuota({ signal, readBigModelApiKey: readKey })))(signal, readKey)
                : poll[id](signal)
              let timer: ReturnType<typeof setTimeout> | undefined
              const waiting = new Promise<'pending'>(resolve => { if (id === 'zcode') timer = setTimeout(() => resolve('pending'), Math.max(1, Math.floor(timeoutMs / 2))) })
              const selected = await Promise.race([request, waiting]).finally(() => { if (timer) clearTimeout(timer) })
              if (selected === 'pending') {
                if (!keyPending) { result = await request }
                else {
                deferred = true
                void request.then(() => inFlight.delete(id), () => inFlight.delete(id))
                return pendingQuota()
                }
              } else {
                result = selected
              }
            } catch (error) {
              if (!signal.aborted) reportWidgetDiagnostic(diagnostic, { stage: 'quota', result: 'failed', provider: id })
              throw error
            }
            const { quota, retryAfterSeconds } = result
            signal.throwIfAborted()
            if (typeof retryAfterSeconds === 'number' && Number.isFinite(retryAfterSeconds) && retryAfterSeconds > 0) {
              blockedUntil.set(id, now() + retryAfterSeconds * 1000)
              reportWidgetDiagnostic(diagnostic, { stage: 'quota', result: 'backoff', provider: id })
              throw new Error('Widget quota rate limited')
            }
            if (quota.provider !== id || quota.source === 'antigravity-cli' || quota.connection !== 'connected' || quota.rateLimited) {
              const result = quota.provider !== id || quota.source === 'antigravity-cli' ? 'not_fresh'
                : quota.rateLimited ? 'backoff' : quota.connection === 'disconnected' ? 'disconnected' : 'not_fresh'
              reportWidgetDiagnostic(diagnostic, { stage: 'quota', result, provider: id })
              throw new Error('Widget quota not fresh')
            }
            reportWidgetDiagnostic(diagnostic, { stage: 'quota', result: 'fresh', provider: id })
            return quota
          } finally {
            if (!deferred) inFlight.delete(id)
          }
        }))
        const sample = antigravitySample?.()
        const age = sample ? now() - Date.parse(sample.updatedAt) : NaN
        const cached = sample && age >= 0 && age < 5 * 60_000 && sample.windows.length > 0
          ? { provider: 'antigravity' as const, source: 'antigravity-cli' as const,
              connection: 'connected' as const, primary: sample.windows[0]!, details: sample.windows,
              updatedAt: sample.updatedAt, planLabel: null, footerLines: [] }
          : null
        const [rows, optional] = await Promise.all([
          required,
          cached ?? pollAntigravity?.(signal).catch(() => null),
        ])
        return optional ? [...rows, optional] : rows
      })()])
    } finally {
      if (diagnostic && timeout.aborted && signal.reason === timeout.reason) {
        reportWidgetDiagnostic(diagnostic, { stage: 'quota', result: 'deadline' })
      }
      if (onAbort) signal.removeEventListener('abort', onAbort)
      attempt.abort()
    }
  }
}
