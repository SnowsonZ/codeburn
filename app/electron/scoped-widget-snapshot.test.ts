import { describe, expect, it } from 'vitest'
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as wait } from 'node:timers/promises'
import { makeScopedWidgetUsage, startScopedWidgetSnapshots } from './scoped-widget-snapshot'
import { WIDGET_EXTENSION_ID } from './widget-snapshot'

const at = new Date(2026, 0, 8, 12)
const tz = Intl.DateTimeFormat().resolvedOptions().timeZone
const selection = { scope: 'combined', provider: 'all' } as const
const fixture = () => ({
  usageReport: { window: { version: 1, from: '2026-01-02', to: '2026-01-08', timeZone: tz, provider: 'all', asOf: at.toISOString() },
    coverage: 'partial', providerDays: [
      { date: '2026-01-08', provider: 'codex', tokens: 10, input: 8, cached: 4 },
      { date: '2026-01-08', provider: 'hermes', tokens: 60, input: 20, cached: 7 },
    ] },
  history: { daily: [{ date: '2026-01-08', inputTokens: 15, outputTokens: 42, cacheReadTokens: 11, cacheWriteTokens: 2 }] },
  combined: { combined: { deviceCount: 2, includedCount: 1, reachableCount: 1 } },
})

describe('scoped widget snapshots', () => {
  it('accounts for every tool and rejects stale windows and mismatched breakdowns', () => {
    const value = makeScopedWidgetUsage(fixture(), selection, at, tz)!
    expect(value).toMatchObject({ version: 2, day: '2026-01-08', coverage: 'partial', devices: 2, included: 1 })
    expect(value.days).toHaveLength(7)
    expect(value.days.at(-1)?.tokens).toBe(70)
    expect(value.agents.find(a => a.id === 'other')?.tokens).toBe(60)
    expect(makeScopedWidgetUsage(fixture(), selection, new Date(2026, 0, 9, 0), tz)).toBeNull()
    const invalid = fixture()
    invalid.usageReport.providerDays[0]!.tokens += 1
    expect(makeScopedWidgetUsage(invalid, selection, at, tz)).toBeNull()
  })

  it('advances the usage file even while the quota request has not settled', async () => {
    const home = await mkdtemp(join(tmpdir(), 'cb-widget-v2-'))
    const container = join(home, 'Library', 'Containers', WIDGET_EXTENSION_ID, 'Data')
    const dir = join(container, 'Library', 'Application Support', 'CodeBurn Widgets')
    await mkdir(container, { recursive: true })
    let called: string[] | undefined
    let quotaAborted = false
    const stop = startScopedWidgetSnapshots(home, async args => { called = args; return fixture() },
      signal => new Promise((_resolve, reject) => signal.addEventListener('abort', () => {
        quotaAborted = true; reject(signal.reason)
      }, { once: true })), { selection: () => selection, now: () => at })
    try {
      let output: string | undefined
      for (let i = 0; i < 50 && !output; i++) {
        output = await readFile(join(dir, 'usage-v2.json'), 'utf8').catch(() => undefined)
        if (!output) await wait(20)
      }
      expect(called).toContain('--usage-report')
      expect(JSON.parse(output!)).toMatchObject({ scope: 'combined', coverage: 'partial' })
      expect(quotaAborted).toBe(false)
      await expect(readFile(join(dir, 'quota-v2.json'))).rejects.toMatchObject({ code: 'ENOENT' })
    } finally { stop(); await rm(home, { recursive: true, force: true }) }
  })
})

it('publishes one machine-account quota and fences a late combined report after a provider/scope switch', async () => {
  const home = await mkdtemp(join(tmpdir(), 'cb-widget-scope-fence-'))
  const container = join(home, 'Library', 'Containers', WIDGET_EXTENSION_ID, 'Data')
  const dir = join(container, 'Library', 'Application Support', 'CodeBurn Widgets')
  await mkdir(container, { recursive: true })
  let chosen: { scope: 'local' | 'combined'; provider: string } = { ...selection }
  let quotaReads = 0, usageReads = 0
  let stamp = new Date(at.getTime())
  let release!: (value: unknown) => void
  const held = new Promise(resolve => { release = resolve })
  const week = { label: 'Weekly', percent: 0, resetsAt: null }
  const official = { label: 'Gemini · Weekly · weekly', percent: 0.35, resetsAt: null }
  const output = (part: string) => readFile(join(dir, part + '-v2.json'), 'utf8').then(JSON.parse).catch(() => null)
  const until = async (predicate: () => unknown | Promise<unknown>) => {
    for (let i = 0; i < 150; i++) {
      if (await predicate()) return
      await wait(6)
    }
    throw new Error('fixture not observed')
  }
  const stop = startScopedWidgetSnapshots(home, async args => {
    usageReads++
    if (usageReads === 1) return held
    expect(args.slice(args.indexOf('--scope'), args.indexOf('--scope') + 4)).toEqual(['--scope', 'local', '--provider', 'codex'])
    const next = fixture()
    next.usageReport.window = { ...next.usageReport.window, provider: 'codex', asOf: stamp.toISOString() }
    next.usageReport.providerDays = [next.usageReport.providerDays[0]!]
    next.history.daily[0] = { date: '2026-01-08', inputTokens: 1, outputTokens: 2, cacheReadTokens: 4, cacheWriteTokens: 3 }
    return next
  }, async () => {
    quotaReads++
    return [
      { provider: 'codex', connection: 'connected', primary: week, details: [], planLabel: null, footerLines: [] },
      { provider: 'zcode', connection: 'connected', primary: week, details: [], planLabel: null, footerLines: [] },
      { provider: 'antigravity', source: 'antigravity-cli', connection: 'connected', primary: official, details: [], planLabel: null, footerLines: [] },
    ]
  }, { selection: () => chosen, now: () => stamp, cadenceMs: 15 })
  try {
    await until(async () => usageReads === 1 && await output('quota'))
    const snapshot = await output('quota')
    expect(snapshot).toMatchObject({ version: 2, scope: 'account-local', updatedAt: at.toISOString() })
    expect(snapshot.agents.at(-1)).toMatchObject({ id: 'antigravity', windows: [official], source: 'antigravity-cli' })
    chosen = { scope: 'local', provider: 'codex' }
    stamp = new Date(at.getTime() + 1)
    release(fixture())
    await until(async () => (await output('usage'))?.provider === 'codex')
    expect(await output('usage')).toMatchObject({ scope: 'local', provider: 'codex', updatedAt: stamp.toISOString() })
    expect(await output('quota')).toEqual(snapshot)
    expect(quotaReads).toBe(1)
  } finally { stop(); await rm(home, { recursive: true, force: true }) }
})
