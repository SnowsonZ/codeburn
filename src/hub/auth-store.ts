import { randomBytes } from 'crypto'
import { chmod, mkdir, readFile, rename, unlink, writeFile } from 'fs/promises'
import { hostname } from 'os'
import { dirname, join } from 'path'

import { getConfigDir, readConfig, saveConfig } from '../config.js'
import { loadOrCreateIdentity } from '../sharing/identity.js'
import { getSharingDir } from '../sharing/store.js'
import { redactSensitiveText } from './types.js'

export type HubAuthStore = {
  version: 1
  tokens: Record<string, { hubId: string; url: string; deviceId: string; syncToken: string; updatedAt: string }>
}

export function hubAuthPath(): string {
  return join(getConfigDir(), 'hub-auth.json')
}

export async function readHubAuth(): Promise<HubAuthStore> {
  try {
    const parsed = JSON.parse(await readFile(hubAuthPath(), 'utf-8')) as Partial<HubAuthStore>
    if (parsed?.version === 1 && parsed.tokens && typeof parsed.tokens === 'object') {
      return { version: 1, tokens: parsed.tokens }
    }
  } catch {
    /* ignore */
  }
  return { version: 1, tokens: {} }
}

export function isPermittedHubUrl(value: string): boolean {
  try {
    const url = new URL(value)
    if (url.username || url.password || url.search || url.hash) return false
    if (url.protocol === 'https:') return true
    return url.protocol === 'http:' && (url.hostname === 'localhost' || url.hostname === '[::1]' || /^127(?:\.\d{1,3}){3}$/.test(url.hostname))
  } catch { return false }
}

export function registeredDeviceId(config: { hubs?: { id: string; url: string }[] }, auth: HubAuthStore): string | undefined {
  return (config.hubs ?? []).map(h => {
    const token = auth.tokens[h.id]
    return token && token.url.replace(/\/+$/, '') === h.url.replace(/\/+$/, '') ? token.deviceId : undefined
  }).find(Boolean)
}

export async function writeHubAuth(store: HubAuthStore): Promise<void> {
  const path = hubAuthPath()
  await mkdir(dirname(path), { recursive: true, mode: 0o700 })
  const tmp = `${path}.${randomBytes(8).toString('hex')}.tmp`
  await writeFile(tmp, JSON.stringify(store, null, 2) + '\n', { mode: 0o600 })
  await chmod(tmp, 0o600).catch(() => {})
  try {
    await rename(tmp, path)
  } catch (err) {
    await unlink(tmp).catch(() => {})
    throw err
  }
}

export async function registerWithHub(
  rawUrl: string,
  opts: {
    hubId?: string
    hubName?: string
    deviceName?: string
    pairingKey?: string
    pairingKeyFile?: string
    rePair?: boolean
    deviceId?: string
    callbackUrl?: string
  } = {},
): Promise<{ hubId: string; url: string; deviceId: string; hubFingerprint?: string }> {
  const normalizedUrl = rawUrl.replace(/\/+$/, '')
  if (!isPermittedHubUrl(normalizedUrl)) throw new Error('Hub URL requires HTTPS except on loopback')
  const identity = await loadOrCreateIdentity(getSharingDir())
  const config = await readConfig()
  const existingAuth = await readHubAuth()
  const previous = Object.values(existingAuth.tokens).find(t => t.url.replace(/\/+$/, '') === normalizedUrl)
  const deviceId = opts.deviceId?.trim() || previous?.deviceId || identity.fingerprint.slice(0, 12)
  const deviceName = opts.deviceName?.trim() || config.deviceName || identity.name || hostname()

  let pairingCode = opts.pairingKey?.trim() || ''
  if (!pairingCode && opts.pairingKeyFile) {
    pairingCode = (await readFile(opts.pairingKeyFile, 'utf-8')).trim()
  }

  const parsedUrl = new URL(normalizedUrl)
  const hubId = opts.hubId?.trim() || parsedUrl.hostname.split('.')[0] || 'home'
  const hubName = opts.hubName?.trim() || hubId

  // If re-registering an already paired device without a pairing key, authenticate with existing syncToken
  const existingToken = Object.values(existingAuth.tokens).find(t => t.url.replace(/\/+$/, '') === normalizedUrl && t.deviceId === deviceId)?.syncToken

  const headers: Record<string, string> = { 'Content-Type': 'application/json' }
  if (pairingCode) {
    headers.Authorization = `Bearer ${pairingCode}`
  } else if (existingToken) {
    headers.Authorization = `Bearer ${existingToken}`
  }

  const res = await fetch(`${normalizedUrl}/api/v1/devices/register`, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      id: deviceId,
      name: deviceName,
      fingerprint: identity.fingerprint,
      ...(opts.callbackUrl ? { callbackUrl: opts.callbackUrl } : {}),
      ...(opts.rePair ? { rePair: true } : {}),
    }),
    signal: AbortSignal.timeout(10_000),
    redirect: 'error',
  })
  if (!res.ok) {
    const text = redactSensitiveText(await res.text().catch(() => ''), 160)
    throw new Error(`Hub registration failed (${res.status}): ${text || res.statusText}`)
  }
  const data = (await res.json()) as { deviceId: string; syncToken: string; hubFingerprint?: string }

  const hubs = [...(config.hubs ?? [])].filter(h => h.id !== hubId && h.url !== normalizedUrl)
  hubs.unshift({
    id: hubId,
    name: hubName,
    url: normalizedUrl,
    ...(data.hubFingerprint ? { fingerprint: data.hubFingerprint } : {}),
  })
  config.hubs = hubs
  if (!config.deviceName) config.deviceName = deviceName
  await saveConfig(config)

  existingAuth.tokens[hubId] = {
    hubId,
    url: normalizedUrl,
    deviceId: data.deviceId,
    syncToken: data.syncToken,
    updatedAt: new Date().toISOString(),
  }
  await writeHubAuth(existingAuth)

  return {
    hubId,
    url: normalizedUrl,
    deviceId: data.deviceId,
    hubFingerprint: data.hubFingerprint,
  }
}
