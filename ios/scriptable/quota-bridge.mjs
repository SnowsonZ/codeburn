import { timingSafeEqual } from 'node:crypto'
import { constants } from 'node:fs'
import { open, readFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const agentIds = ['codex', 'zcode', 'antigravity']
const quotaAgentIds = ['codex', 'zcode']
const snapshotPath = join(homedir(), 'Library', 'Containers', 'local.codeburn.bigmodel.widgets', 'Data',
  'Library', 'Application Support', 'CodeBurn Widgets', 'snapshot.json')
const maxSnapshotBytes = 256 * 1024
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
    return (snapshot?.version === 1 || snapshot?.version === 2) ? snapshot : null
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

function sanitizeWindows(windows, agentId) {
  if (!Array.isArray(windows)) return []
  return windows.slice(0, agentId === 'antigravity' ? 24 : 2).filter(window =>
    typeof window?.label === 'string' && window.label.length <= 120 &&
    Number.isFinite(window.percent) && window.percent >= 0 && window.percent <= 1 &&
    (window.resetsAt === null || isDate(window.resetsAt))
  ).map(({ label, percent, resetsAt }) => ({ label, percent, resetsAt: isoDate(resetsAt) }))
}

function quotaFields(quota, version = 1) {
  if (!isDate(quota?.updatedAt) || !Array.isArray(quota.agents)) return null
  const ids = quota.agents.length === agentIds.length ? agentIds : quotaAgentIds
  if (quota.agents.length !== ids.length || !ids.every(id => quota.agents.filter(row => row?.id === id).length === 1)) return null
  const agents = ids.map(id => {
    const row = quota.agents.find(entry => entry.id === id)
    return {
      id,
      stale: row?.stale === true,
      windows: sanitizeWindows(row.windows, id),
    }
  })
  const out = { version, updatedAt: isoDate(quota.updatedAt), agents }
  if (version === 2 && Array.isArray(quota.entries)) {
    out.entries = quota.entries
      .filter(entry => entry && agentIds.includes(entry.agent) && typeof entry.accountId === 'string' && typeof entry.deviceId === 'string')
      .map(entry => ({
        agent: entry.agent,
        accountId: entry.accountId,
        accountLabel: typeof entry.accountLabel === 'string' ? entry.accountLabel : entry.accountId,
        deviceId: entry.deviceId,
        ...(Array.isArray(entry.deviceIds) ? { deviceIds: [...new Set(entry.deviceIds.filter(id => typeof id === 'string'))].sort() } : {}),
        ...(typeof entry.deviceName === 'string' ? { deviceName: entry.deviceName } : {}),
        updatedAt: isoDate(entry.updatedAt) ?? isoDate(quota.updatedAt),
        ...(entry.stale === true ? { stale: true } : {}),
        ...(typeof entry.planLabel === 'string' ? { planLabel: entry.planLabel } : {}),
        windows: sanitizeWindows(entry.windows, entry.agent),
      }))
  }
  return out
}

function count(value) {
  return Number.isSafeInteger(value) && value >= 0 ? value : null
}

function usageFields(usage, version = 1) {
  if (!isDate(usage?.updatedAt) || !calendarDay(usage.day) ||
      !Array.isArray(usage.agents) || !Array.isArray(usage.days)) return null
  const agents = agentIds.map(id => {
    const row = usage.agents.find(entry => entry?.id === id)
    return { id, tokens: count(row?.tokens), input: count(row?.input), cached: count(row?.cached) }
  })
  const days = usage.days.slice(0, 7).filter(row => calendarDay(row?.day))
    .map(({ day, tokens }) => ({ day, tokens: count(tokens) }))
  const out = { version, updatedAt: isoDate(usage.updatedAt), day: usage.day, agents, days }
  if (version === 2 && Array.isArray(usage.records)) {
    out.records = usage.records
      .filter(rec => rec && calendarDay(rec.day) && typeof rec.deviceId === 'string' && typeof rec.accountId === 'string' && agentIds.includes(rec.agent))
      .map(rec => ({
        day: rec.day,
        deviceId: rec.deviceId,
        accountId: rec.accountId,
        agent: rec.agent,
        tokens: count(rec.tokens),
        input: count(rec.input),
        cached: count(rec.cached),
      }))
  }
  return out
}

// The top-level timestamp is a complete-commit marker. Legacy payloads can
// still be decoded, but neither a pair of matching block times nor a partial
// snapshot is evidence of a complete refresh.
function committedSnapshot(snapshot) {
  const version = snapshot?.version
  if (version !== 1 && version !== 2) return null
  const updatedAt = isoDate(snapshot?.updatedAt)
  if (!updatedAt || snapshot.usage?.updatedAt !== snapshot.updatedAt ||
      snapshot.quota?.updatedAt !== snapshot.updatedAt) return null
  const usage = usageFields(snapshot.usage, version)
  const quota = quotaFields(snapshot.quota, version)
  if (!usage || !quota || !agentIds.every(id =>
    snapshot.usage.agents.filter(row => row?.id === id).length === 1
  ) || snapshot.usage.agents.length !== agentIds.length ||
      usage.agents.some(row => row.tokens === null || row.input === null || row.cached === null ||
        row.cached > row.input || row.input > row.tokens) ||
      snapshot.usage.days.length !== 7 || usage.days.length !== 7 || new Set(usage.days.map(row => row.day)).size !== 7 ||
      usage.days.at(-1)?.day !== usage.day || usage.days.some(row => row.tokens === null)) return null

  if (version === 2) {
    if (usage.records && usage.records.some(rec => rec.tokens === null || rec.input === null || rec.cached === null ||
        rec.cached > rec.input || rec.input > rec.tokens)) return null
    if (quota.entries && quota.entries.length > 0) {
      const validEntries = quota.entries.every(entry =>
        entry.windows.length > 0 &&
        entry.windows.length === new Set(entry.windows.map(w => w.label)).size
      )
      if (!validEntries) return null
    }
    const devices = Array.isArray(snapshot.devices)
      ? snapshot.devices.filter(d => d && typeof d.id === 'string' && typeof d.name === 'string')
          .map(d => ({ id: d.id, name: d.name, online: Boolean(d.online), lastSyncAt: isoDate(d.lastSyncAt) ?? updatedAt }))
      : []
    const accounts = Array.isArray(snapshot.accounts)
      ? snapshot.accounts.filter(a => a && typeof a.id === 'string' && typeof a.provider === 'string' && typeof a.label === 'string')
          .map(a => ({ id: a.id, provider: a.provider, label: a.label }))
      : []
    return { version: 2, updatedAt, devices, accounts, usage, quota }
  }

  if (quota.agents.some(row => row.stale || row.windows.length === 0 ||
      row.windows.length !== new Set(row.windows.map(window => window.label)).size ||
      row.windows.length !== snapshot.quota.agents.find(agent => agent.id === row.id).windows?.length)) return null
  return { version: 1, updatedAt, usage, quota }
}

function matchFilter(value, filter, aliases = []) {
  if (!filter || filter === 'all') return true
  const needle = filter.toLowerCase()
  if (String(value ?? '').toLowerCase() === needle) return true
  return aliases.some(alias => String(alias ?? '').toLowerCase() === needle)
}

export function filterSnapshot(snapshot, deviceParam, accountParam) {
  if (!snapshot || snapshot.version !== 2) return snapshot
  const dev = deviceParam && deviceParam !== 'all' ? deviceParam : null
  const acct = accountParam && accountParam !== 'all' ? accountParam : null
  if (!dev && !acct) return snapshot

  const deviceById = new Map((snapshot.devices ?? []).map(d => [d.id, d.name]))
  const accountById = new Map((snapshot.accounts ?? []).map(a => [a.id, a.label]))

  const records = (snapshot.usage.records ?? []).filter(rec =>
    matchFilter(rec.deviceId, dev, [deviceById.get(rec.deviceId)]) &&
    matchFilter(rec.accountId, acct, [accountById.get(rec.accountId)])
  )

  const todayMap = new Map(agentIds.map(id => [id, { id, tokens: 0, input: 0, cached: 0 }]))
  const dayMap = new Map(snapshot.usage.days.map(d => [d.day, 0]))
  for (const rec of records) {
    if (dayMap.has(rec.day)) dayMap.set(rec.day, dayMap.get(rec.day) + rec.tokens)
    if (rec.day === snapshot.usage.day) {
      const slot = todayMap.get(rec.agent)
      if (slot) {
        slot.tokens += rec.tokens
        slot.input += rec.input
        slot.cached += rec.cached
      }
    }
  }

  const entries = (snapshot.quota.entries ?? []).filter(entry =>
    matchFilter(entry.deviceId, dev, [entry.deviceName, deviceById.get(entry.deviceId),
      ...(entry.deviceIds ?? []).flatMap(id => [id, deviceById.get(id)])]) &&
    matchFilter(entry.accountId, acct, [entry.accountLabel, accountById.get(entry.accountId)])
  )
  const quotaAgents = []
  for (const id of agentIds) {
    const group = entries.filter(e => e.agent === id)
    if (!group.length) {
      if (id !== 'antigravity') quotaAgents.push({ id, stale: false, windows: [] })
      continue
    }
    const chosen = group[0]
    quotaAgents.push({ id, stale: chosen.stale === true, windows: chosen.windows })
  }

  return {
    ...snapshot,
    usage: {
      ...snapshot.usage,
      agents: agentIds.map(id => todayMap.get(id)),
      days: snapshot.usage.days.map(d => ({ day: d.day, tokens: dayMap.get(d.day) ?? 0 })),
      records,
    },
    quota: {
      ...snapshot.quota,
      agents: quotaAgents,
      entries,
    },
  }
}

function parseRoute(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl.startsWith('/')) return null
  let parsed
  try {
    parsed = new URL(rawUrl, 'http://localhost')
  } catch {
    return null
  }
  const pathname = parsed.pathname
  const frame = pathname.match(/^\/codeburn-vinyl\/(light|dark|walnut)-(\d{1,2})\.png$/)
  if (frame && !parsed.search && Number(frame[2]) >= 2 && Number(frame[2]) <= 36) {
    return { kind: 'vinyl', finish: frame[1], groove: Number(frame[2]) }
  }
  if (!['/codeburn-quota', '/codeburn-usage', '/codeburn-snapshot'].includes(pathname)) return null
  for (const key of parsed.searchParams.keys()) {
    if (key !== 'device' && key !== 'account') return null
  }
  return {
    kind: 'data',
    pathname,
    device: parsed.searchParams.get('device') ?? undefined,
    account: parsed.searchParams.get('account') ?? undefined,
  }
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
    const route = parseRoute(request.url)
    if (!route) return send(404, { error: 'not_found' })
    if (request.method !== 'GET') return send(405, { error: 'method_not_allowed' })
    const presented = Buffer.from(request.headers.authorization ?? '')
    if (presented.length !== authorization.length || !timingSafeEqual(presented, authorization)) {
      return send(401, { error: 'unauthorized' })
    }
    if (route.kind === 'vinyl') {
      const png = await readFile(join(vinylDirectory, `${route.finish}-${route.groove}.png`)).catch(() => null)
      if (!png || png.length > 256 * 1024) return send(404, { error: 'not_found' })
      response.writeHead(200, {
        'Content-Type': 'image/png', 'Content-Length': png.length, 'Cache-Control': 'private, no-store',
        'X-Content-Type-Options': 'nosniff',
      })
      return response.end(png)
    }
    const raw = committedSnapshot(await readSnapshot(file).catch(() => null))
    const snapshot = filterSnapshot(raw, route.device, route.account)
    const body = route.pathname === '/codeburn-snapshot' ? snapshot
      : route.pathname === '/codeburn-quota' ? snapshot?.quota : snapshot?.usage
    if (!body) return send(503, { error: route.pathname === '/codeburn-quota' ? 'quota_unavailable'
      : route.pathname === '/codeburn-usage' ? 'usage_unavailable' : 'snapshot_unavailable' })
    send(200, body)
  })
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const keyFile = process.argv[2]
  if (!keyFile) throw new Error('Widget access key file is required')
  const accessKey = (await readFile(keyFile, 'utf8')).trim()
  quotaServer(accessKey).listen(37461, '127.0.0.1')
}
