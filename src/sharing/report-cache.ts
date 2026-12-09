import { createHash, randomUUID } from 'node:crypto'
import { mkdir, readdir, readFile, rename, stat, unlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { MenubarPayload } from '../menubar-json.js'
import { exactPayload } from './exact-usage.js'
import { reportWindowKey, type ReportWindow } from './report-window.js'
import type { RemoteDevice } from './store.js'

const MAX_STALE_MS = 6 * 60 * 60 * 1000
const RETAIN_MS = 24 * 60 * 60 * 1000

function prefix(peer: RemoteDevice, window: ReportWindow): string {
  // Bind to the current pairing without serializing its bearer token.
  return createHash('sha256').update(JSON.stringify([peer.fingerprint, peer.token, reportWindowKey(window)])).digest('hex')
}

export async function storeExactReport(dir: string, peer: RemoteDevice, payload: MenubarPayload): Promise<void> {
  const w = payload.usageReport?.window
  if (!w || payload.usageReport?.coverage !== 'available') return
  const cache = join(dir, 'usage-reports')
  const key = prefix(peer, w)
  const stamp = Date.parse(w.asOf)
  await mkdir(cache, { recursive: true, mode: 0o700 })
  const path = join(cache, `${key}.${String(stamp).padStart(14, '0')}.json`)
  const temp = `${path}.${randomUUID()}.tmp`
  try {
    await writeFile(temp, JSON.stringify(payload), { mode: 0o600, flag: 'wx' })
    // Keep generations independent. A slower older writer cannot overwrite a
    // newer generation while background UI and widget polls race each other.
    await rename(temp, path)
  } finally { await unlink(temp).catch(() => {}) }
  const names = await readdir(cache)
  const recent = names.filter(name => name.startsWith(`${key}.`) && name.endsWith('.json')).sort().reverse()
  await Promise.all(recent.slice(4).map(name => unlink(join(cache, name)).catch(() => {})))
  await Promise.all(names.filter(name => /^\w{64}\.\d{14}\.(json|.*\.tmp)$/.test(name)).map(async name => {
    const file = join(cache, name)
    const info = await stat(file).catch(() => undefined)
    if (info && Date.now() - info.mtimeMs > RETAIN_MS) await unlink(file).catch(() => {})
  }))
}

export async function readCompatibleReport(dir: string, peer: RemoteDevice, wanted: ReportWindow): Promise<MenubarPayload | undefined> {
  const cache = join(dir, 'usage-reports'), key = prefix(peer, wanted)
  const now = Date.parse(wanted.asOf)
  const names = await readdir(cache).catch(() => [])
  for (const name of names.filter(name => name.startsWith(`${key}.`) && /^\w{64}\.\d{14}\.json$/.test(name)).sort().reverse()) {
    try {
      const stamp = Number(name.split('.')[1])
      if (stamp > now || now - stamp > MAX_STALE_MS) continue
      const raw = JSON.parse(await readFile(join(cache, name), 'utf8')) as MenubarPayload
      const win = raw.usageReport?.window
      if (!win || reportWindowKey(win) !== reportWindowKey(wanted) || Date.parse(win.asOf) !== stamp
        || win.endExclusive > wanted.endExclusive || raw.usageReport?.coverage !== 'available') continue
      const payload = exactPayload(raw, win)
      if (payload) return payload
    } catch { /* corrupt cache is not a zero, try older compatible evidence */ }
  }
  return undefined
}
