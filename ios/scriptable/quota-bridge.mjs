import { timingSafeEqual } from 'node:crypto'
import { constants } from 'node:fs'
import { open, readFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const agentIds = ['codex', 'zcode', 'antigravity']
const scopedAgentIds = [...agentIds, 'other']
const quotaAgentIds = ['codex', 'zcode']
const snapshotPath = join(homedir(), 'Library', 'Containers', 'local.codeburn.bigmodel.widgets', 'Data',
  'Library', 'Application Support', 'CodeBurn Widgets', 'snapshot.json')
const maxSnapshotBytes = 32 * 1024
const vinylDirectory = fileURLToPath(new URL('../../mac/Widgets/Vinyl/', import.meta.url))

async function readSnapshot(file) {
  const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const info = await handle.stat()
    if (!info.isFile() || info.size > maxSnapshotBytes || info.uid !== process.getuid() || (info.mode & 0o077)) {
      return null
    }
    const buffer = Buffer.alloc(maxSnapshotBytes + 1)
    const { bytesRead } = await handle.read(buffer)
    if (bytesRead > maxSnapshotBytes) return null
    const snapshot = JSON.parse(buffer.toString('utf8', 0, bytesRead))
    return snapshot?.version === 1 || snapshot?.version === 2 ? snapshot : null
  } finally {
    await handle.close()
  }
}

function isDate(value) {
  return typeof value === 'string' && Number.isFinite(Date.parse(value))
}

function calendarDay(value) {
  return typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value) && isoDate(value)?.slice(0, 10) === value
}

function isoDate(value) {
  return isDate(value) ? new Date(value).toISOString() : null
}

function quotaAgentFields(row) {
  if (!row || row.stale === true || !Array.isArray(row.windows) || row.windows.length === 0 ||
      row.windows.length > (row.id === 'antigravity' ? 24 : 2)) return null
  if (row.id === 'antigravity' && row.source !== 'antigravity-cli') return null
  const labels = new Set()
  const windows = []
  for (const window of row.windows) {
    if (typeof window?.label !== 'string' || window.label.length > 120 || !window.label.trim() ||
        labels.has(window.label) || !Number.isFinite(window.percent) || window.percent < 0 || window.percent > 1 ||
        (window.resetsAt !== null && !isDate(window.resetsAt))) return null
    labels.add(window.label)
    windows.push({ label: window.label, percent: window.percent, resetsAt: isoDate(window.resetsAt) })
  }
  return { id: row.id, stale: false, windows, ...(row.id === 'antigravity' ? { source: 'antigravity-cli' } : {}) }
}

function quotaFields(quota) {
  if (!isDate(quota?.updatedAt) || !Array.isArray(quota.agents) ||
      quota.agents.some(row => !agentIds.includes(row?.id))) return null
  const agents = quotaAgentIds.map(id => {
    const rows = quota.agents.filter(row => row?.id === id)
    return rows.length === 1 ? quotaAgentFields(rows[0]) : null
  })
  if (agents.some(row => !row)) return null
  const optional = quota.agents.filter(row => row?.id === 'antigravity')
  const official = optional.length === 1 ? quotaAgentFields(optional[0]) : null
  if (official) agents.push(official)
  return { version: 1, updatedAt: isoDate(quota.updatedAt), agents }
}

function count(value) {
  return Number.isSafeInteger(value) && value >= 0 ? value : null
}

function usageFields(usage) {
  if (!isDate(usage?.updatedAt) || !calendarDay(usage.day) ||
      !Array.isArray(usage.agents) || !Array.isArray(usage.days)) return null
  const agents = agentIds.map(id => {
    const row = usage.agents.find(entry => entry?.id === id)
    return { id, tokens: count(row?.tokens), input: count(row?.input), cached: count(row?.cached) }
  })
  const days = usage.days.slice(0, 7).filter(row => calendarDay(row?.day))
    .map(({ day, tokens }) => ({ day, tokens: count(tokens) }))
  return { version: 1, updatedAt: isoDate(usage.updatedAt), day: usage.day, agents, days }
}

// The top-level timestamp is a complete-commit marker. Legacy payloads can
// still be decoded, but neither a pair of matching block times nor a partial
// snapshot is evidence of a complete refresh.
function committedSnapshot(snapshot) {
  if (snapshot?.version !== 1) return null
  const updatedAt = isoDate(snapshot?.updatedAt)
  if (!updatedAt || snapshot.usage?.updatedAt !== snapshot.updatedAt ||
      snapshot.quota?.updatedAt !== snapshot.updatedAt) return null
  const usage = usageFields(snapshot.usage)
  const quota = quotaFields(snapshot.quota)
  if (!usage || !quota || !agentIds.every(id =>
    snapshot.usage.agents.filter(row => row?.id === id).length === 1
  ) || snapshot.usage.agents.length !== agentIds.length ||
      usage.agents.some(row => row.tokens === null || row.input === null || row.cached === null ||
        row.cached > row.input || row.input > row.tokens) ||
      snapshot.usage.days.length !== 7 || usage.days.length !== 7 || new Set(usage.days.map(row => row.day)).size !== 7 ||
      usage.days.at(-1)?.day !== usage.day || usage.days.some(row => row.tokens === null)) return null
  return { version: 1, updatedAt, usage, quota }
}

export function scopedUsageFields(usage) {
  if (usage?.version !== 2 || !isDate(usage.updatedAt) || !calendarDay(usage.day) ||
      !['local', 'combined'].includes(usage.scope) || !['available', 'partial'].includes(usage.coverage) ||
      typeof usage.provider !== 'string' || !/^[a-zA-Z0-9_.-]{1,80}$/.test(usage.provider) ||
      typeof usage.timeZone !== 'string' || count(usage.included) === null || count(usage.devices) === null ||
      count(usage.reachable) === null || usage.reachable < 1 || usage.reachable > usage.included || usage.included > usage.devices || !Array.isArray(usage.agents) || usage.agents.length !== scopedAgentIds.length ||
      !Array.isArray(usage.days) || usage.days.length !== 7 || usage.days.at(-1)?.day !== usage.day) return null
  try { new Intl.DateTimeFormat('en', { timeZone: usage.timeZone }) } catch { return null }
  const last = Date.parse(usage.day)
  const agents = scopedAgentIds.map(id => {
    const found = usage.agents.filter(r => r?.id === id)
    if (found.length !== 1) return null
    const { tokens, input, cached } = found[0]
    if ([tokens, input, cached].some(n => count(n) === null) || cached > input || input > tokens) return null
    return { id, tokens, input, cached }
  })
  const days = usage.days.map((r, i) => {
    const day = new Date(last + (i - 6) * 86400000).toISOString().slice(0, 10)
    return r?.day === day && count(r.tokens) !== null ? { day, tokens: r.tokens } : null
  })
  if (agents.some(r => !r) || days.some(r => !r) || agents.reduce((sum, row) => sum + row.tokens, 0) !== days.at(-1).tokens) return null
  const { day, updatedAt, scope, provider, coverage, timeZone, included, devices, reachable } = usage
  return { version: 2, day, updatedAt, scope, provider, coverage, timeZone, included, devices, reachable, agents, days }
}

export function scopedQuotaFields(quota) {
  if (quota?.version !== 2 || quota.scope !== 'account-local') return null
  const value = quotaFields(quota)
  return value ? { ...value, version: 2, scope: 'account-local' } : null
}

export function quotaServer(accessKey, file = snapshotPath) {
  if (!/^[a-f0-9]{64}$/.test(accessKey)) throw new Error('Invalid widget access key')
  const authorization = Buffer.from(`Bearer ${accessKey}`)
  return createServer({ requestTimeout: 5000, headersTimeout: 5000 }, async (request, response) => {
    const send = (status, body) => {
      response.writeHead(status, {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
      })
      response.end(JSON.stringify(body))
    }
    const route = request.url
    const frame = route?.match(/^\/codeburn-vinyl\/(light|dark|walnut)-(\d{1,2})\.png$/)
    const frameValid = frame && Number(frame[2]) >= 2 && Number(frame[2]) <= 36
    if (!['/codeburn-quota', '/codeburn-usage', '/codeburn-snapshot', '/codeburn-v2-usage', '/codeburn-v2-quota'].includes(route) && !frameValid) {
      return send(404, { error: 'not_found' })
    }
    if (request.method !== 'GET') return send(405, { error: 'method_not_allowed' })
    const presented = Buffer.from(request.headers.authorization ?? '')
    if (presented.length !== authorization.length || !timingSafeEqual(presented, authorization)) {
      return send(401, { error: 'unauthorized' })
    }
    if (frameValid) {
      const png = await readFile(join(vinylDirectory, `${frame[1]}-${Number(frame[2])}.png`)).catch(() => null)
      if (!png || png.length > 256 * 1024) return send(404, { error: 'not_found' })
      response.writeHead(200, {
        'Content-Type': 'image/png', 'Content-Length': png.length, 'Cache-Control': 'private, no-store',
        'X-Content-Type-Options': 'nosniff',
      })
      return response.end(png)
    }
    if (route === '/codeburn-v2-usage' || route === '/codeburn-v2-quota') {
      const isUsage = route === '/codeburn-v2-usage'
      const block = await readSnapshot(join(dirname(file), isUsage ? 'usage-v2.json' : 'quota-v2.json')).catch(() => null)
      let value = isUsage ? scopedUsageFields(block) : scopedQuotaFields(block)
      // A last-known v1 quota is still account-scoped. It can seed a newly
      // upgraded reader; retain the original timestamp, never a usage stamp.
      if (!value && !isUsage) {
        const legacy = committedSnapshot(await readSnapshot(file).catch(() => null))?.quota
        if (legacy) value = { ...legacy, version: 2, scope: 'account-local', legacy: true }
      }
      return value ? send(200, value) : send(503, { error: isUsage ? 'usage_unavailable' : 'quota_unavailable' })
    }
    const snapshot = committedSnapshot(await readSnapshot(file).catch(() => null))
    const body = route === '/codeburn-snapshot' ? snapshot
      : route === '/codeburn-quota' ? snapshot?.quota : snapshot?.usage
    if (!body) return send(503, { error: route === '/codeburn-quota' ? 'quota_unavailable'
      : route === '/codeburn-usage' ? 'usage_unavailable' : 'snapshot_unavailable' })
    send(200, body)
  })
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const keyFile = process.argv[2]
  if (!keyFile) throw new Error('Widget access key file is required')
  const accessKey = (await readFile(keyFile, 'utf8')).trim()
  quotaServer(accessKey).listen(37461, '127.0.0.1')
}
