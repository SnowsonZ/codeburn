import { randomBytes, timingSafeEqual } from 'crypto'
import { existsSync } from 'fs'
import { chmod, mkdir, readFile, rename, unlink, writeFile } from 'fs/promises'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'http'
import { createServer as createHttpsServer, type Server as HttpsServer } from 'https'
import type { AddressInfo } from 'net'
import { dirname, join } from 'path'
import { fileURLToPath } from 'url'

import { getCodeburnCacheDir } from '../cache-dir.js'
import { readConfig, type CodeburnConfig } from '../config.js'
import { antigravityFallbackId } from '../account-resolver.js'
import { loadSingleAccountPolicy } from '../single-account-policy.js'
import { loadOrCreateIdentity, type Identity } from '../sharing/identity.js'
import { MirrorStore, validateDeviceId } from './mirror-store.js'
import { dedupeQuotaSnapshots } from './quota-dedup.js'
import {
  redactSensitiveText,
  sanitizeAccountRef,
  sanitizeWhyDiagnostics,
  sanitizeSyncPushRequest,
  type DeviceRegistration,
  type QuotaSnapshotRecord,
  type RemoteMirrorBundle,
  type SyncPullResponse,
  type SyncPushRequest,
} from './types.js'
import { buildWidgetSnapshotV2, filterWidgetSnapshotV2 } from './widget-snapshot-v2.js'

export const DEFAULT_HUB_PORT = 37461
export const DEFAULT_HUB_HOST = '127.0.0.1'

const MAX_BODY_BYTES = 16 * 1024 * 1024
const ONLINE_WINDOW_MS = 10 * 60 * 1000
const DEFAULT_PAIRING_CODE_TTL_MS = 10 * 60 * 1000

function projectAntigravityQuota(rows: QuotaSnapshotRecord[], config: CodeburnConfig): QuotaSnapshotRecord[] {
  return rows.map(row => {
    if (row.provider !== 'antigravity' || row.accountId !== `antigravity-unidentified-${row.deviceId}`) return row
    if (rows.some(other => other.deviceId === row.deviceId && other.provider === 'antigravity' && /^antigravity-[0-9a-f]{12}$/.test(other.accountId))) return row
    const id = antigravityFallbackId(config, row.deviceId)
    return id ? { ...row, accountId: id, accountLabel: config.accountAliases?.[id] || 'Antigravity' } : row
  })
}

export type HubServerOptions = {
  host?: string
  port?: number
  dataDir?: string
  widgetKeyFile?: string
  widgetAccessKey?: string
  pairingKeyFile?: string
  pairingKey?: string
  vinylDir?: string
  tls?: { cert: string; key: string }
  /** Optional hook to merge local `home` direct-refresh quota snapshots into `/api/v1/quota`. */
  localQuotaProvider?: () => Promise<QuotaSnapshotRecord[]>
}

type TokenStore = {
  version: 1
  tokens: Record<string, { deviceId: string; fingerprint?: string; issuedAt: string }>
}

type EphemeralPairingCode = {
  code: string
  expiresAt: number
}

function safeEqual(a: string, b: string): boolean {
  const ab = Buffer.from(a)
  const bb = Buffer.from(b)
  return ab.length === bb.length && timingSafeEqual(ab, bb)
}

function validateCallbackUrl(raw: unknown): string | undefined {
  if (typeof raw !== 'string' || !raw.trim()) return undefined
  try {
    const u = new URL(raw.trim())
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return undefined
    if (u.username || u.password) return undefined
    return u.origin + u.pathname.replace(/\/+$/, '')
  } catch {
    return undefined
  }
}

export function resolveDefaultVinylDir(baseUrl: string = import.meta.url): string {
  const candidates = [
    fileURLToPath(new URL('./vinyl/', baseUrl)),
    fileURLToPath(new URL('../mac/Widgets/Vinyl/', baseUrl)),
    fileURLToPath(new URL('../../mac/Widgets/Vinyl/', baseUrl)),
    join(process.cwd(), 'mac', 'Widgets', 'Vinyl'),
  ]
  for (const dir of candidates) {
    if (existsSync(dir)) return dir
  }
  return candidates[0]!
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body)
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  })
  res.end(payload)
}

async function readJsonBody<T>(req: IncomingMessage): Promise<T> {
  const chunks: Buffer[] = []
  let total = 0
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    total += buf.length
    if (total > MAX_BODY_BYTES) {
      throw new Error('payload_too_large')
    }
    chunks.push(buf)
  }
  const text = Buffer.concat(chunks).toString('utf-8').trim()
  if (!text) return {} as T
  return JSON.parse(text) as T
}

async function atomicWritePrivateFile(filePath: string, content: string): Promise<void> {
  await mkdir(dirname(filePath), { recursive: true, mode: 0o700 })
  const tmp = `${filePath}.${randomBytes(8).toString('hex')}.tmp`
  await writeFile(tmp, content, { mode: 0o600 })
  await chmod(tmp, 0o600).catch(() => {})
  try {
    await rename(tmp, filePath)
  } catch (err) {
    await unlink(tmp).catch(() => {})
    throw err
  }
}

export class HubServer {
  readonly dataDir: string
  readonly store: MirrorStore
  readonly pairingKeyFile: string
  private readonly host: string
  private readonly port: number
  private readonly widgetKeyFile: string
  private readonly vinylDir: string
  private readonly tls?: { cert: string; key: string }
  private readonly localQuotaProvider?: () => Promise<QuotaSnapshotRecord[]>

  private server: Server | HttpsServer | null = null
  private identity: Identity | null = null
  private widgetAccessKey: string
  private pairingKey: string
  private ephemeralPairingCodes: EphemeralPairingCode[] = []
  private whyRequests = new Map<string, { deviceId: string; sessionId: string; resolve: (value: unknown) => void }>()
  private tokenStore: TokenStore = { version: 1, tokens: {} }

  constructor(opts: HubServerOptions = {}) {
    this.host = opts.host ?? DEFAULT_HUB_HOST
    this.port = opts.port ?? DEFAULT_HUB_PORT
    this.dataDir = opts.dataDir ?? join(getCodeburnCacheDir(), 'hub')
    this.store = new MirrorStore(join(this.dataDir, 'mirrors'))
    this.widgetKeyFile = opts.widgetKeyFile ?? join(this.dataDir, 'widget-access-key')
    this.widgetAccessKey = opts.widgetAccessKey ?? ''
    this.pairingKeyFile = opts.pairingKeyFile ?? join(this.dataDir, 'pairing-key')
    this.pairingKey = opts.pairingKey ?? ''
    this.vinylDir = opts.vinylDir ?? resolveDefaultVinylDir()
    this.tls = opts.tls
    this.localQuotaProvider = opts.localQuotaProvider
  }

  getAddress(): { host: string; port: number; url: string } {
    if (!this.server) throw new Error('HubServer is not running')
    const addr = this.server.address() as AddressInfo
    const proto = this.tls ? 'https' : 'http'
    return {
      host: addr.address,
      port: addr.port,
      url: `${proto}://${addr.address}:${addr.port}`,
    }
  }

  getWidgetAccessKey(): string {
    return this.widgetAccessKey
  }

  getPairingKey(): string {
    return this.pairingKey
  }

  /** Mint a one-time short-lived pairing code for authorizing a new Spoke device. */
  createPairingCode(ttlMs = DEFAULT_PAIRING_CODE_TTL_MS): { code: string; expiresAt: string } {
    const now = Date.now()
    this.ephemeralPairingCodes = this.ephemeralPairingCodes.filter(c => c.expiresAt > now)
    const code = randomBytes(16).toString('hex')
    const expiresAt = now + Math.max(1000, ttlMs)
    this.ephemeralPairingCodes.push({ code, expiresAt })
    return { code, expiresAt: new Date(expiresAt).toISOString() }
  }

  getIdentity(): Identity {
    if (!this.identity) throw new Error('HubServer not initialized')
    return this.identity
  }

  private tokensPath(): string {
    return join(this.dataDir, 'hub-tokens.json')
  }

  private async loadState(): Promise<void> {
    await mkdir(this.dataDir, { recursive: true, mode: 0o700 })
    await chmod(this.dataDir, 0o700).catch(() => {})

    this.identity = await loadOrCreateIdentity(join(this.dataDir, 'identity'))

    if (!this.widgetAccessKey) {
      try {
        const existingKey = (await readFile(this.widgetKeyFile, 'utf-8')).trim()
        if (/^[a-f0-9]{64}$/.test(existingKey)) {
          this.widgetAccessKey = existingKey
        }
      } catch {
        /* will generate */
      }
      if (!this.widgetAccessKey) {
        this.widgetAccessKey = randomBytes(32).toString('hex')
        await atomicWritePrivateFile(this.widgetKeyFile, this.widgetAccessKey + '\n')
      }
    }

    if (!this.pairingKey) {
      try {
        const existingPairing = (await readFile(this.pairingKeyFile, 'utf-8')).trim()
        if (/^[a-f0-9]{64}$/.test(existingPairing)) {
          this.pairingKey = existingPairing
        }
      } catch {
        /* will generate */
      }
      if (!this.pairingKey) {
        this.pairingKey = randomBytes(32).toString('hex')
        await atomicWritePrivateFile(this.pairingKeyFile, this.pairingKey + '\n')
      }
    }

    try {
      const parsed = JSON.parse(await readFile(this.tokensPath(), 'utf-8')) as Partial<TokenStore>
      if (parsed?.version === 1 && parsed.tokens && typeof parsed.tokens === 'object') {
        this.tokenStore = { version: 1, tokens: parsed.tokens }
      }
    } catch {
      this.tokenStore = { version: 1, tokens: {} }
    }
  }

  private async persistTokens(): Promise<void> {
    await atomicWritePrivateFile(this.tokensPath(), JSON.stringify(this.tokenStore, null, 2) + '\n')
  }

  private extractBearer(req: IncomingMessage): string | null {
    const auth = req.headers.authorization
    if (!auth || !auth.startsWith('Bearer ')) return null
    return auth.slice('Bearer '.length).trim()
  }

  private authenticateDevice(req: IncomingMessage): { deviceId: string; fingerprint?: string; token: string } | null {
    const presented = this.extractBearer(req)
    if (!presented) return null
    for (const [token, info] of Object.entries(this.tokenStore.tokens)) {
      if (safeEqual(token, presented)) {
        return { ...info, token }
      }
    }
    return null
  }

  private verifyPairingAuthorization(req: IncomingMessage, bodyCode?: string): boolean {
    const candidate = (bodyCode?.trim() || this.extractBearer(req) || '').trim()
    if (!candidate) return false
    if (this.pairingKey && safeEqual(candidate, this.pairingKey)) {
      return true
    }
    const now = Date.now()
    this.ephemeralPairingCodes = this.ephemeralPairingCodes.filter(c => c.expiresAt > now)
    const idx = this.ephemeralPairingCodes.findIndex(c => safeEqual(candidate, c.code))
    if (idx !== -1) {
      // Consume one-time pairing code on successful use
      this.ephemeralPairingCodes.splice(idx, 1)
      return true
    }
    return false
  }

  private authenticateWidget(req: IncomingMessage): boolean {
    const presented = this.extractBearer(req)
    if (!presented || !this.widgetAccessKey) return false
    return safeEqual(presented, this.widgetAccessKey)
  }

  private async listEnrichedDevices(): Promise<DeviceRegistration[]> {
    const meta = await this.store.readDevicesMeta()
    const nowMs = Date.now()
    return Object.values(meta.devices)
      .map(d => {
        const lastMs = d.lastSyncAt ? Date.parse(d.lastSyncAt) : NaN
        const online = !Number.isNaN(lastMs) && nowMs - lastMs <= ONLINE_WINDOW_MS
        return { ...d, online }
      })
      .sort((a, b) => a.name.localeCompare(b.name))
  }

  private async handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? '/', `http://${req.headers.host || '127.0.0.1'}`)
    const pathname = url.pathname
    const method = req.method ?? 'GET'

    // Health endpoint (unauthenticated lightweight ping)
    if (pathname === '/health' && method === 'GET') {
      return sendJson(res, 200, { ok: true, fingerprint: this.identity?.fingerprint })
    }

    // 1. Device registration (requires home pairing authorization for new devices,
    //    or proof of existing device token + matching fingerprint for re-registration)
    if (pathname === '/api/v1/devices/register') {
      if (method !== 'POST') return sendJson(res, 405, { error: 'method_not_allowed' })
      try {
        const body = await readJsonBody<{
          id?: string
          name?: string
          fingerprint?: string
          callbackUrl?: string
          pairingKey?: string
          pairingCode?: string
          rePair?: boolean
          accounts?: DeviceRegistration['accounts']
        }>(req)
        if (!body.id || !body.name) {
          return sendJson(res, 400, { error: 'missing_device_id_or_name' })
        }
        const fingerprint = typeof body.fingerprint === 'string' ? body.fingerprint.trim() : ''
        if (!fingerprint) {
          return sendJson(res, 400, { error: 'missing_device_fingerprint' })
        }

        const deviceId = validateDeviceId(body.id)
        const deviceName = redactSensitiveText(body.name, 80) || deviceId
        const callbackUrl = validateCallbackUrl(body.callbackUrl)
        const accounts = Array.isArray(body.accounts)
          ? body.accounts.map(sanitizeAccountRef).filter((a): a is NonNullable<typeof a> => a !== undefined)
          : undefined
        const nowIso = new Date().toISOString()

        const existingEntries = Object.entries(this.tokenStore.tokens).filter(([, info]) => info.deviceId === deviceId)
        let syncToken: string | undefined

        if (existingEntries.length > 0) {
          // Existing deviceId: must either present its own valid syncToken with matching fingerprint,
          // OR present valid home pairing authorization with explicit `rePair: true`.
          const deviceAuth = this.authenticateDevice(req)
          const existingFingerprint = existingEntries[0]![1].fingerprint

          if (deviceAuth && deviceAuth.deviceId === deviceId) {
            if (!existingFingerprint || !safeEqual(existingFingerprint, fingerprint)) {
              return sendJson(res, 403, { error: 'device_identity_mismatch' })
            }
            syncToken = deviceAuth.token
          } else {
            if (body.rePair !== true) return sendJson(res, 403, { error: 'explicit_repair_required' })
            const hasPairingAuth = this.verifyPairingAuthorization(req, body.pairingCode || body.pairingKey)
            if (!hasPairingAuth) return sendJson(res, 401, { error: 'pairing_authorization_required' })
            for (const [tok] of existingEntries) delete this.tokenStore.tokens[tok]
            syncToken = randomBytes(32).toString('hex')
            this.tokenStore.tokens[syncToken] = { deviceId, fingerprint, issuedAt: nowIso }
            await this.persistTokens()
          }
        } else {
          // Brand-new deviceId: MUST be authorized by home pairing key or one-time pairing code
          const hasPairingAuth = this.verifyPairingAuthorization(req, body.pairingCode || body.pairingKey)
          if (!hasPairingAuth) {
            return sendJson(res, 401, { error: 'pairing_authorization_required' })
          }
          syncToken = randomBytes(32).toString('hex')
          this.tokenStore.tokens[syncToken] = {
            deviceId,
            fingerprint,
            issuedAt: nowIso,
          }
          await this.persistTokens()
        }

        await this.store.upsertDeviceMeta({
          id: deviceId,
          name: deviceName,
          fingerprint,
          ...(callbackUrl ? { callbackUrl } : {}),
          ...(accounts ? { accounts } : {}),
          registeredAt: nowIso,
          lastSyncAt: nowIso,
          online: true,
        })

        return sendJson(res, 200, {
          deviceId,
          syncToken,
          hubFingerprint: this.identity?.fingerprint,
          registeredAt: nowIso,
        })
      } catch (err) {
        return sendJson(res, 400, { error: redactSensitiveText(err instanceof Error ? err.message : 'invalid_request', 120) })
      }
    }

    // 2. Authenticated device APIs
    if (pathname.startsWith('/api/v1/')) {
      const auth = this.authenticateDevice(req)
      if (!auth) return sendJson(res, 401, { error: 'unauthorized' })

      if (pathname === '/api/v1/sync/capabilities' && method === 'GET') {
        return sendJson(res, 200, { dailyHermesMerge: true, callAccounts: true })
      }

      // GET /api/v1/devices
      if (pathname === '/api/v1/devices') {
        if (method !== 'GET') return sendJson(res, 405, { error: 'method_not_allowed' })
        const devices = await this.listEnrichedDevices()
        const meta = await this.store.readDevicesMeta()
        return sendJson(res, 200, {
          serverTime: new Date().toISOString(),
          devices,
          cursors: meta.cursors,
        })
      }

      if (pathname === '/api/v1/why/poll' && method === 'GET') {
        const pending = [...this.whyRequests.entries()].find(([, r]) => r.deviceId === auth.deviceId)
        return sendJson(res, 200, pending ? { id: pending[0], sessionId: pending[1].sessionId } : {})
      }
      if (pathname === '/api/v1/why/respond' && method === 'POST') {
        const body = await readJsonBody<{ id?: string; payload?: unknown }>(req)
        const pending = typeof body.id === 'string' ? this.whyRequests.get(body.id) : undefined
        if (!pending || pending.deviceId !== auth.deviceId) return sendJson(res, 404, { error: 'not_found' })
        this.whyRequests.delete(body.id!)
        pending.resolve(sanitizeWhyDiagnostics(body.payload, pending.sessionId))
        return sendJson(res, 200, { ok: true })
      }

      // POST /api/v1/sync/push
      if (pathname === '/api/v1/sync/push') {
        if (method !== 'POST') return sendJson(res, 405, { error: 'method_not_allowed' })
        try {
          const rawBody = await readJsonBody<SyncPushRequest>(req)
          if (!rawBody.device?.id) return sendJson(res, 400, { error: 'missing_device' })
          const deviceId = validateDeviceId(rawBody.device.id)
          if (deviceId !== auth.deviceId) {
            return sendJson(res, 403, { error: 'device_token_mismatch' })
          }
          // Enforce runtime allowlist & partition binding on receive
          const body = sanitizeSyncPushRequest(rawBody, auth.deviceId)
          await this.store.withDevicePushLock(deviceId, async () => {
            const previousCursor = (await this.store.readDevicesMeta()).cursors[deviceId]
            const previousMs = previousCursor ? Date.parse(previousCursor) : NaN
            const cursor = new Date(Math.max(Date.now(), Number.isFinite(previousMs) ? previousMs + 1 : 0)).toISOString()

            let upsertedSessions = 0
            if (Array.isArray(body.sessions) && body.sessions.length > 0) {
              upsertedSessions = await this.store.upsertSessions(deviceId, body.sessions, cursor)
            }
            let upsertedDaily = 0
            if (Array.isArray(body.dailyEntries) && body.dailyEntries.length > 0) {
              upsertedDaily = await this.store.upsertDailyEntries(deviceId, body.dailyEntries)
            }
            let upsertedYield = 0
            if (Array.isArray(body.yieldRecords) && body.yieldRecords.length > 0) {
              upsertedYield = await this.store.upsertYieldRecords(deviceId, body.yieldRecords)
            }
            if (Array.isArray(body.optimizeFindings)) {
              await this.store.writeOptimizeFindings(deviceId, body.optimizeFindings)
            }
            if (Array.isArray(body.quotaSnapshots)) {
              await this.store.writeQuotaSnapshots(deviceId, body.quotaSnapshots)
            }

            const existingMeta = (await this.store.readDevicesMeta()).devices[deviceId]
            const callbackUrl = validateCallbackUrl(body.callbackUrl) ?? existingMeta?.callbackUrl
            await this.store.upsertDeviceMeta(
              {
                id: deviceId,
                name: body.device.name || deviceId,
                ...(existingMeta?.fingerprint ? { fingerprint: existingMeta.fingerprint } : {}),
                ...(callbackUrl ? { callbackUrl } : {}),
                registeredAt: existingMeta?.registeredAt ?? cursor,
                lastSyncAt: cursor,
                online: true,
                ...(body.accounts ? { accounts: body.accounts } : {}),
              },
              cursor,
            )

            return sendJson(res, 200, {
              ok: true,
              deviceId,
              cursor,
              upsertedSessions,
              upsertedDaily,
              upsertedYield,
              batchCursorVersion: 1,
            })
          })
          return
        } catch (err) {
          return sendJson(res, 400, { error: redactSensitiveText(err instanceof Error ? err.message : 'invalid_push_payload', 120) })
        }
      }

      // GET /api/v1/sync/pull?exclude=<id>&cursors=<json>
      if (pathname === '/api/v1/sync/pull') {
        if (method !== 'GET') return sendJson(res, 405, { error: 'method_not_allowed' })
        const excludeId = url.searchParams.get('exclude')?.trim() || ''
        let clientCursors: Record<string, string> = {}
        const rawCursors = url.searchParams.get('cursors')
        if (rawCursors) {
          try {
            const parsed = JSON.parse(rawCursors) as unknown
            if (parsed && typeof parsed === 'object') {
              clientCursors = parsed as Record<string, string>
            }
          } catch {
            return sendJson(res, 400, { error: 'invalid_cursors_json' })
          }
        }

        const meta = await this.store.readDevicesMeta()
        const devices = await this.listEnrichedDevices()
        const bundles: RemoteMirrorBundle[] = []

        for (const dev of devices) {
          if (dev.id === excludeId) continue
          const serverCursor = meta.cursors[dev.id] || dev.lastSyncAt || ''
          const clientCursor = clientCursors[dev.id]
          if (clientCursor && serverCursor && clientCursor >= serverCursor) {
            continue
          }
          const [sessionsByMonth, dailyEntries, yieldRecords, optimizeFindings, quotaSnapshots] = await Promise.all([
            this.store.readSessionsByMonth(dev.id, clientCursor),
            this.store.readDailyEntries(dev.id),
            this.store.readYieldRecords([dev.id]),
            this.store.readOptimizeFindings([dev.id]),
            this.store.readQuotaSnapshots([dev.id]),
          ])
          bundles.push({
            device: { id: dev.id, name: dev.name },
            sessionsByMonth,
            dailyEntries,
            yieldRecords,
            optimizeFindings,
            quotaSnapshots,
            cursor: serverCursor,
          })
        }

        const response: SyncPullResponse = {
          serverTime: new Date().toISOString(),
          devices,
          bundles,
          cursors: meta.cursors,
        }
        return sendJson(res, 200, response)
      }

      // GET /api/v1/quota?device=&account=
      if (pathname === '/api/v1/quota') {
        if (method !== 'GET') return sendJson(res, 405, { error: 'method_not_allowed' })
        const deviceParam = url.searchParams.get('device')?.trim()
        const accountParam = url.searchParams.get('account')?.trim()
        const [mirrored, localExtra] = await Promise.all([
          this.store.readQuotaSnapshots(),
          this.localQuotaProvider ? this.localQuotaProvider().catch(() => []) : Promise.resolve([]),
        ])
        const config = await readConfig().catch(() => ({}))
        let merged = dedupeQuotaSnapshots(projectAntigravityQuota([...mirrored, ...localExtra], config))
        if (deviceParam && deviceParam !== 'all') {
          const allowed = new Set(deviceParam.split(',').map(s => s.trim()).filter(Boolean))
          merged = merged.filter(q =>
            allowed.has(q.deviceId) || (q.deviceIds?.some(id => allowed.has(id)) ?? false),
          )
        }
        if (accountParam && accountParam !== 'all') {
          const allowed = new Set(accountParam.split(',').map(s => s.trim()).filter(Boolean))
          merged = merged.filter(q => allowed.has(q.accountId))
        }
        return sendJson(res, 200, {
          updatedAt: new Date().toISOString(),
          quotas: merged,
        })
      }

      // GET /api/v1/devices/:id/session-why?sessionId=
      const whyMatch = pathname.match(/^\/api\/v1\/devices\/([^/]+)\/session-why$/)
      if (whyMatch) {
        if (method !== 'GET') return sendJson(res, 405, { error: 'method_not_allowed' })
        const targetId = decodeURIComponent(whyMatch[1]!)
        const sessionId = url.searchParams.get('sessionId')?.trim()
        if (!sessionId) return sendJson(res, 400, { error: 'missing_session_id' })

        const devices = await this.listEnrichedDevices()
        const target = devices.find(d => d.id === targetId)
        if (!target || !target.online) return sendJson(res, 503, { error: 'device_offline', deviceId: targetId, deviceName: target?.name ?? targetId })
        if (!(await this.store.readSessions([targetId])).some(s => s.sessionId === sessionId)) return sendJson(res, 404, { error: 'session_not_found' })
        if (this.whyRequests.size >= 64) return sendJson(res, 503, { error: 'busy' })
        const id = randomBytes(16).toString('hex')
        const payload = await new Promise<unknown>(resolve => {
          const timer = setTimeout(() => { this.whyRequests.delete(id); resolve(null) }, 4500)
          this.whyRequests.set(id, { deviceId: targetId, sessionId, resolve: value => { clearTimeout(timer); resolve(value) } })
        })
        if (!payload) return sendJson(res, 503, { error: 'device_offline', deviceId: targetId, deviceName: target.name })
        return sendJson(res, 200, payload)
      }

      return sendJson(res, 404, { error: 'not_found' })
    }

    // 3. Widget endpoints (64-hex widget access key)
    const frameMatch = pathname.match(/^\/codeburn-vinyl\/(light|dark|walnut)-(\d{1,2})\.png$/)
    const frameValid = Boolean(frameMatch && Number(frameMatch[2]) >= 2 && Number(frameMatch[2]) <= 36)
    const isWidgetJson = pathname === '/codeburn-snapshot' || pathname === '/codeburn-usage' || pathname === '/codeburn-quota'

    if (isWidgetJson || frameValid) {
      if (method !== 'GET') return sendJson(res, 405, { error: 'method_not_allowed' })
      if (!this.authenticateWidget(req)) return sendJson(res, 401, { error: 'unauthorized' })

      if (frameValid && frameMatch) {
        const png = await readFile(join(this.vinylDir, `${frameMatch[1]}-${Number(frameMatch[2])}.png`)).catch(() => null)
        if (!png || png.length > 256 * 1024) return sendJson(res, 404, { error: 'not_found' })
        res.writeHead(200, {
          'Content-Type': 'image/png',
          'Content-Length': png.length,
          'Cache-Control': 'private, no-store',
          'X-Content-Type-Options': 'nosniff',
        })
        res.end(png)
        return
      }

      const [sessions, quotaSnapshots, devices, localExtra] = await Promise.all([
        this.store.readSessions(),
        this.store.readQuotaSnapshots(),
        this.listEnrichedDevices(),
        this.localQuotaProvider ? this.localQuotaProvider().catch(() => []) : Promise.resolve([]),
      ])

      const config = await readConfig().catch(() => ({} as Awaited<ReturnType<typeof readConfig>>))
      const singlePolicy = config.singleAccountProviders ? await loadSingleAccountPolicy(config, this.store, 'local', [], sessions) : undefined
      if (singlePolicy) {
        for (const q of localExtra) singlePolicy.observe(q.deviceId, q.provider, q.accountId)
      }
      const fullSnapshot = buildWidgetSnapshotV2({
        sessions: singlePolicy ? sessions.map(s => singlePolicy.projectSession(s, 'local')) : sessions,
        quotaSnapshots: projectAntigravityQuota([...quotaSnapshots, ...localExtra], config),
        devices,
      })
      const filtered = filterWidgetSnapshotV2(fullSnapshot, {
        device: url.searchParams.get('device'),
        account: url.searchParams.get('account'),
      })

      if (pathname === '/codeburn-snapshot') return sendJson(res, 200, filtered)
      if (pathname === '/codeburn-usage') return sendJson(res, 200, { version: 2, ...filtered.usage })
      return sendJson(res, 200, { version: 2, ...filtered.quota })
    }

    return sendJson(res, 404, { error: 'not_found' })
  }

  async start(): Promise<{ host: string; port: number; url: string }> {
    await this.loadState()
    const handler = (req: IncomingMessage, res: ServerResponse) => {
      void this.handleRequest(req, res).catch(err => {
        if (!res.headersSent) {
          sendJson(res, 500, { error: redactSensitiveText(err instanceof Error ? err.message : 'internal_error', 120) })
        }
      })
    }
    this.server = this.tls
      ? createHttpsServer({ cert: this.tls.cert, key: this.tls.key, requestTimeout: 15_000, headersTimeout: 10_000 }, handler)
      : createServer({ requestTimeout: 15_000, headersTimeout: 10_000 }, handler)

    await new Promise<void>((resolve, reject) => {
      this.server!.once('error', reject)
      this.server!.listen(this.port, this.host, () => {
        this.server!.off('error', reject)
        resolve()
      })
    })
    return this.getAddress()
  }

  async stop(): Promise<void> {
    for (const request of this.whyRequests.values()) request.resolve(null)
    this.whyRequests.clear()
    if (!this.server) return
    const srv = this.server
    this.server = null
    await new Promise<void>(resolve => srv.close(() => resolve()))
  }
}
