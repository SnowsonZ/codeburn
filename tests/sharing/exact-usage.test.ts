import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises'
import { execFileSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { buildMenubarPayload } from '../../src/menubar-json.js'
import { combineExactReports } from '../../src/sharing/combined-report.js'
import { exactPayload, usageTokens } from '../../src/sharing/exact-usage.js'
import { addRemote, pullExactDevices, summarizeExactDevices } from '../../src/sharing/host.js'
import { generateIdentity } from '../../src/sharing/identity.js'
import { PeerStore } from '../../src/sharing/pairing.js'
import { ShareServer } from '../../src/sharing/share-server.js'
import { readCompatibleReport, storeExactReport } from '../../src/sharing/report-cache.js'
import { createReportWindow, parseReportQuery, type ReportWindow } from '../../src/sharing/report-window.js'

function payload(window: ReportWindow, tokens: number) {
  const data = buildMenubarPayload({ label: 'fixture', cost: 3, calls: 1, sessions: 1,
    savingsUSD: 0, categories: [], models: [], inputTokens: tokens - 4, outputTokens: 1, cacheReadTokens: 2, cacheWriteTokens: 1 }, [], null,
  [{ date: window.to, cost: 3, savingsUSD: 0, calls: 1, inputTokens: tokens - 4,
    outputTokens: 1, cacheReadTokens: 2, cacheWriteTokens: 1, topModels: [] }])
  data.usageReport = { window, coverage: 'available', providerDays: [{ date: window.to, provider: 'claude', tokens, input: tokens - 1, cached: 2 }] }
  return data
}

const at = new Date('2026-01-09T01:00:00.000Z')
const window = (atTime = at, provider = 'claude') => createReportWindow({ day: '2026-01-08', provider }, atTime, 'Asia/Taipei')

describe('exact combined report', () => {
  it('uses an immutable half-open civil window and validates all echoed inputs', () => {
    const week = createReportWindow({ period: 'week', provider: 'codex' }, new Date('2026-01-08T15:59:59.999Z'), 'Asia/Taipei')
    expect(week).toMatchObject({ from: '2026-01-02', to: '2026-01-08', start: '2026-01-01T16:00:00.000Z', endExclusive: '2026-01-08T16:00:00.000Z' })
    expect(parseReportQuery(JSON.stringify(week))).toEqual(week)
    expect(() => parseReportQuery(JSON.stringify({ ...week, endExclusive: '2026-01-08T15:00:00.000Z' }))).toThrow()
    expect(exactPayload(payload(window(), 70), window(at, 'codex'))).toBeUndefined()
    expect(exactPayload({ ...payload(window(), 70), usageReport: undefined }, window())).toBeUndefined()
    const dst = createReportWindow({ day: '2026-03-08' }, new Date('2026-03-22T12:00:00Z'), 'America/New_York')
    expect(Date.parse(dst.endExclusive) - Date.parse(dst.start)).toBe(23 * 3600_000)
  })

  it('runs real CLI parsing in Taipei and UTC, excludes the eighth day, and applies a provider restriction', async () => {
    const home = await mkdtemp(join(tmpdir(), 'cb-exact-cli-'))
    try {
      const dir = join(home, '.claude', 'projects', 'synthetic')
      await mkdir(dir, { recursive: true })
      const points: Array<[string, number]> = [
        ['2025-12-31T15:59:59.000Z', 5], ['2025-12-31T16:00:00.000Z', 11],
        ['2026-01-01T16:00:00.000Z', 20], ['2026-01-07T16:00:00.000Z', 30],
        ['2026-01-08T15:59:59.000Z', 40], ['2026-01-08T16:00:00.000Z', 70],
      ]
      for (const [index, [timestamp, tokens]] of points.entries()) {
        const sessionId = `fixture-${index}`
        await writeFile(join(dir, `${sessionId}.jsonl`), [
          JSON.stringify({ type: 'user', sessionId, timestamp, message: { role: 'user', content: 'fixture' } }),
          JSON.stringify({ type: 'assistant', sessionId, timestamp, message: { id: sessionId, role: 'assistant', type: 'message',
            model: 'claude-sonnet-4-5', content: [{ type: 'text', text: 'done' }], usage: { input_tokens: tokens, output_tokens: 0 } } }),
        ].join('\n'))
      }
      const run = (zone: string, from: string, to: string, provider = 'claude') => JSON.parse(execFileSync(process.execPath,
        ['--import', 'tsx', 'src/cli.ts', 'status', '--format', 'menubar-json', '--usage-report', '--from', from, '--to', to, '--provider', provider], {
          env: { ...process.env, HOME: home, USERPROFILE: home, CLAUDE_CONFIG_DIR: join(home, '.claude'),
            CODEBURN_CACHE_DIR: join(home, '.cache', zone.replace('/', '-')), TZ: zone }, encoding: 'utf8', timeout: 35_000,
        }))
      const local = run('Asia/Taipei', '2026-01-08', '2026-01-08')
      expect(usageTokens(local.current)).toBe(70)
      expect(usageTokens(run('UTC', '2026-01-08', '2026-01-08').current)).toBe(110)
      const week = run('Asia/Taipei', '2026-01-02', '2026-01-08')
      expect(usageTokens(week.current)).toBe(90)
      expect(week.usageReport.providerDays.reduce((sum: number, p: { tokens: number }) => sum + p.tokens, 0)).toBe(90)
      expect(usageTokens(run('Asia/Taipei', '2026-01-08', '2026-01-08', 'codex').current)).toBe(0)
    } finally { await rm(home, { recursive: true, force: true }) }
  }, 90_000)

  it('marks opaque and undecodable historical files partial without contacting Antigravity', async () => {
    const home = await mkdtemp(join(tmpdir(), 'cb-exact-agy-disk-only-'))
    try {
      const dir = join(home, '.gemini', 'antigravity', 'conversations')
      await mkdir(dir, { recursive: true })
      await writeFile(join(dir, 'opaque.pb'), 'unreadable historical fixture')
      const report = (provider: string) => JSON.parse(execFileSync(process.execPath,
        ['--import', 'tsx', 'src/cli.ts', 'status', '--format', 'menubar-json', '--usage-report', '--period', 'today', '--provider', provider], {
          env: { ...process.env, HOME: home, USERPROFILE: home, CODEBURN_CACHE_DIR: join(home, '.cache', provider), TZ: 'UTC' },
          encoding: 'utf8', timeout: 35_000,
        }))
      expect(report('antigravity').usageReport.coverage).toBe('partial')
      expect(report('codex').usageReport.coverage).toBe('available')
      await rm(join(dir, 'opaque.pb'))
      await writeFile(join(dir, 'bad.db'), 'not a database')
      expect(report('antigravity').usageReport.coverage).toBe('partial')
    } finally { await rm(home, { recursive: true, force: true }) }
  }, 115_000)

  it('keeps legacy peers partial, uses the matching stale generation after a disconnect, and recovers', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'cb-exact-peers-'))
    const identity = await generateIdentity('Synthetic remote')
    const peers = new PeerStore()
    let legacy = true
    const server = new ShareServer({ identity, peers, getUsage: async q => legacy ? { current: { cost: 99 } }
      : payload(parseReportQuery(q.report!), 70) })
    const port = await server.listen(0, '127.0.0.1')
    try {
      await addRemote(`127.0.0.1:${port}`, server.openPairing(), { defaultPort: 7777, dir })
      const wanted = window()
      const incompatible = await pullExactDevices(wanted, 'Local', dir)
      expect(incompatible[1]).toMatchObject({ availability: 'unavailable' })
      expect(incompatible[1]?.payload).toBeUndefined()
      legacy = false
      const fresh = await pullExactDevices(wanted, 'Local', dir)
      expect(fresh[1]?.availability).toBe('fresh')
      const combined = combineExactReports(fresh[0]!.payload!, fresh, wanted)!
      expect(usageTokens(combined.current)).toBe(70)
      expect(usageTokens(combined.history.daily[0]!)).toBe(70)
      expect(summarizeExactDevices(fresh).combined).toMatchObject({ totalTokens: 70, deviceCount: 2, includedCount: 2, reachableCount: 2 })
      await server.close()
      const offline = await pullExactDevices(window(new Date(at.getTime() + 1000)), 'Local', dir)
      expect(offline[1]).toMatchObject({ availability: 'cached', payload: { usageReport: { window: wanted } } })
      expect(summarizeExactDevices(offline).combined).toMatchObject({ totalTokens: 70, includedCount: 2, reachableCount: 1 })
      const otherFilter = await pullExactDevices(window(new Date(at.getTime() + 1000), 'codex'), 'Local', dir)
      expect(otherFilter[1]?.payload).toBeUndefined()
      const nextDay = createReportWindow({ day: '2026-01-09', provider: 'claude' }, at, 'Asia/Taipei')
      expect((await pullExactDevices(nextDay, 'Local', dir))[1]?.availability).toBe('unavailable')
      await server.listen(port, '127.0.0.1')
      expect((await pullExactDevices(wanted, 'Local', dir))[1]?.availability).toBe('fresh')
    } finally { await server.close(); await rm(dir, { recursive: true, force: true }) }
  })

  it('isolates cache by device pairing, filters, zone, date and age; late writes never replace newer evidence', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'cb-exact-cache-'))
    try {
      const peer = { fingerprint: 'fake', token: 'pairing-generation-1', name: 'fixture', host: '127.0.0.1', port: 1, addedAt: 0 }
      const later = window(new Date(at.getTime() + 1000))
      await storeExactReport(dir, peer, payload(later, 90))
      await storeExactReport(dir, peer, payload(window(), 70))
      expect(usageTokens((await readCompatibleReport(dir, peer, later))!.current)).toBe(90)
      expect(usageTokens((await readCompatibleReport(dir, peer, window()))!.current)).toBe(70)
      expect(await readCompatibleReport(dir, { ...peer, token: 'different-pairing' }, later)).toBeUndefined()
      expect(await readCompatibleReport(dir, peer, window(new Date(at.getTime() + 7 * 3600_000)))).toBeUndefined()
    } finally { await rm(dir, { recursive: true, force: true }) }
  })
})
