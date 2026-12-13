import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { describe, expect, it, vi } from 'vitest'

import { makeWidgetUsage, makeWidgetQuota, startWidgetSnapshots, WIDGET_AGENTS, WIDGET_QUOTA_AGENTS, WIDGET_EXTENSION_ID } from './widget-snapshot'
import type { QuotaProvider } from './quota/types'
import { createWidgetQuotaReader } from './quota/widget-refresh'

const now = new Date(2026, 10, 20, 12)
const usage = (date: string, inputTokens = 100, cacheReadTokens = 300) => ({
  date, calls: 1, inputTokens, cacheReadTokens, cacheWriteTokens: 100, outputTokens: 20,
})
const report = (...daily: unknown[]) => ({ history: { daily } })

describe('desktop widget usage snapshot', () => {
  it('includes cached tokens once and computes the weighted cache hit rate', () => {
    const snapshot = makeWidgetUsage([
      report(usage('2026-11-20')),
      report(usage('2026-11-15', 25, 75), usage('2026-11-20', 500, 100)),
      report(),
    ], now)
    expect(snapshot?.agents).toEqual([
      { id: 'codex', tokens: 520, input: 500, cached: 300 },
      { id: 'zcode', tokens: 720, input: 700, cached: 100 },
      { id: 'antigravity', tokens: 0, input: 0, cached: 0 },
    ])
    expect(snapshot?.days).toHaveLength(7)
    expect(snapshot?.days[0]).toEqual({ day: '2026-11-14', tokens: 0 })
    expect(snapshot?.days[1]).toEqual({ day: '2026-11-15', tokens: 220 })
    expect(snapshot?.days[6]).toEqual({ day: '2026-11-20', tokens: 1240 })
  })

  it('rejects a partial or stale CodeBurn scan', () => {
    expect(makeWidgetUsage([report(), { ...report(), hydration: { complete: false } }, report()], now)).toBeNull()
    expect(makeWidgetUsage([report(), report(), { ...report(), stale: true }], now)).toBeNull()
  })

  it('preserves missing counts as unknown even if other agents reported usage', () => {
    const snapshot = makeWidgetUsage([
      report(usage('2026-11-20')),
      report({ date: '2026-11-20', calls: 3, inputTokens: 500 }),
      report(),
    ], now)
    expect(snapshot?.agents[1]).toEqual({ id: 'zcode', tokens: null, input: null, cached: null })
    expect(snapshot?.days.at(-1)?.tokens).toBeNull()
  })
})

describe('desktop widget quota snapshot', () => {
  it('emits fresh official Antigravity windows without truncating the model list', () => {
    const windows = [
      { label: 'Claude and GPT models · Five Hour Limit Remaining', percent: 1, resetsAt: null },
      { label: 'Claude and GPT models · Weekly Limit Remaining', percent: 0.69, resetsAt: null },
      { label: 'Gemini 4 Argon · Gemini 4 Argon Weekly Limit Remaining', percent: 0.68, resetsAt: null },
      { label: 'Gemini Models · Five Hour Limit Remaining', percent: 0.24, resetsAt: null },
      { label: 'Gemini Models · Weekly Limit Remaining', percent: 0.25, resetsAt: null },
    ]
    const row: QuotaProvider = {
      provider: 'antigravity', connection: 'connected', primary: windows[0]!,
      details: windows, planLabel: null, footerLines: [],
    }
    expect(makeWidgetQuota([row], now).agents.map(agent => agent.id)).toEqual(WIDGET_QUOTA_AGENTS)
    expect(makeWidgetQuota([{ ...row, source: 'antigravity-cli' }], now).agents[2])
      .toEqual({ id: 'antigravity', windows })
  })

  it('keeps the last known Codex quota across temporary failures and clears it on disconnect', () => {
    const weekly = { label: 'Weekly', percent: 0.55, resetsAt: '2026-11-22T00:00:00Z' }
    const codex: QuotaProvider = {
      provider: 'codex', connection: 'connected', primary: weekly, details: [weekly],
      planLabel: 'Pro', footerLines: [],
    }
    const live = makeWidgetQuota([codex], now)
    const empty = { ...codex, primary: null, details: [] }
    const retrying = { ...empty, connection: 'transientFailure' } as const
    const first = makeWidgetQuota([retrying], new Date(now.getTime() + 60_000), live)
    const second = makeWidgetQuota([retrying], new Date(now.getTime() + 120_000), first)
    expect(first.agents[0]).toEqual({ id: 'codex', windows: [weekly], stale: true })
    expect(second.agents[0]).toEqual(first.agents[0])
    expect(makeWidgetQuota([{ ...empty, connection: 'disconnected' }], now, second).agents[0])
      .toEqual({ id: 'codex', windows: [] })
    expect(makeWidgetQuota([codex], now, second).agents[0])
      .toEqual({ id: 'codex', windows: [weekly] })
  })

  it('includes published windows only for quota-enabled agents and retains reset time', () => {
    const weekly = { label: 'Weekly', percent: 0.45, resetsAt: '2026-11-22T00:00:00Z' }
    const session = { label: '5-hour', percent: 0.76, resetsAt: null }
    const rows = [
      { provider: 'zcode', connection: 'connected', primary: weekly, details: [session, weekly] },
      { provider: 'antigravity', connection: 'transientFailure', primary: session, details: [session] },
      { provider: 'claude', connection: 'connected', primary: weekly, details: [weekly] },
    ] as QuotaProvider[]
    const snapshot = makeWidgetQuota(rows, now)
    expect(snapshot.agents.map(row => row.id)).toEqual(WIDGET_QUOTA_AGENTS)
    expect(snapshot.agents[1]).toEqual({ id: 'zcode', windows: [weekly, session] })
    expect(snapshot.agents[0]?.windows).toEqual([])
  })
})

it('writes numerical snapshots using the widget’s own sandbox container', async () => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'codeburn-widget-test-'))
  const container = path.join(home, 'Library', 'Containers', WIDGET_EXTENSION_ID, 'Data')
  const destination = path.join(container, 'Library', 'Application Support', 'CodeBurn Widgets', 'snapshot.json')
  await mkdir(container, { recursive: true })
  const readUsage = vi.fn(async (_args: string[], _options: { extraEnv?: NodeJS.ProcessEnv }) => report())
  const readQuota = vi.fn(async () => WIDGET_QUOTA_AGENTS.map(provider => ({
    provider, connection: 'connected' as const,
    primary: { label: 'Weekly', percent: 0, resetsAt: null }, details: [],
    planLabel: null, footerLines: [],
  })))
  const stop = startWidgetSnapshots(home, readUsage, readQuota)
  try {
    await vi.waitFor(async () => {
      const snapshot = JSON.parse(await readFile(destination, 'utf8'))
      expect(snapshot.version).toBe(2)
      expect(Array.isArray(snapshot.devices)).toBe(true)
      expect(Array.isArray(snapshot.accounts)).toBe(true)
      expect(Array.isArray(snapshot.usage.records)).toBe(true)
      expect(Array.isArray(snapshot.quota.entries)).toBe(true)
      expect(snapshot.usage.agents).toEqual(WIDGET_AGENTS.map(id => ({ id, tokens: 0, input: 0, cached: 0 })))
      expect(snapshot.quota.agents).toEqual(WIDGET_QUOTA_AGENTS.map(id => ({
        id, windows: [{ label: 'Weekly', percent: 0, resetsAt: null }],
      })))
      expect(snapshot.updatedAt).toBe(snapshot.usage.updatedAt)
      expect(snapshot.updatedAt).toBe(snapshot.quota.updatedAt)
    })
    expect(readUsage.mock.calls.map(([args]) => args[args.indexOf('--provider') + 1])).toEqual(WIDGET_AGENTS)
    expect(readUsage.mock.calls.every(([, options]) => options.extraEnv?.CODEBURN_RECORDED_GIT_ORIGINS_ONLY === '1')).toBe(true)
    expect(readQuota).toHaveBeenCalledOnce()
  } finally {
    stop()
    await rm(home, { recursive: true, force: true })
  }
})

it('commits new complete usage while a native key read is awaiting authorization', async () => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'codeburn-widget-pending-'))
  const container = path.join(home, 'Library', 'Containers', WIDGET_EXTENSION_ID, 'Data')
  const destination = path.join(container, 'Library', 'Application Support', 'CodeBurn Widgets', 'snapshot.json')
  await mkdir(container, { recursive: true })
  const readUsage = vi.fn(async () => report(usage('2026-11-20')))
  const readQuota = createWidgetQuotaReader({ timeoutMs: 40, readBackoff: async () => null,
    readKey: async () => new Promise(() => {}),
    pollZcode: async (_signal, read) => { await read(); throw new Error('unreachable') },
    poll: { codex: async () => ({ quota: { provider: 'codex', connection: 'connected', accountId: 'current', primary: { label: 'Weekly', percent: 0.2, resetsAt: null }, details: [], planLabel: null, footerLines: [] } }), zcode: async () => { throw new Error('unreachable') } } })
  const stop = startWidgetSnapshots(home, readUsage, readQuota, { now: () => now })
  try {
    await vi.waitFor(async () => {
      const snapshot = JSON.parse(await readFile(destination, 'utf8'))
      expect(snapshot.usage.records.find((r: { agent: string }) => r.agent === 'zcode')).toMatchObject({ accountId: 'unattributed', tokens: 520 })
      expect(snapshot.quota.entries.map((r: { agent: string }) => r.agent)).toEqual(['codex'])
      expect(snapshot.quota.agents.find((r: { id: string }) => r.id === 'zcode')).toEqual({ id: 'zcode', windows: [], stale: true })
    })
  } finally { stop(); await rm(home, { recursive: true, force: true }) }
})

it('retries an incomplete usage scan within the same round without overlapping status scans', async () => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'codeburn-widget-retry-'))
  const container = path.join(home, 'Library', 'Containers', WIDGET_EXTENSION_ID, 'Data')
  const destination = path.join(container, 'Library', 'Application Support', 'CodeBurn Widgets', 'snapshot.json')
  await mkdir(container, { recursive: true })
  let active = 0, maxActive = 0, codexCalls = 0
  const readUsage = vi.fn(async (args: string[]) => {
    active++; maxActive = Math.max(active, maxActive)
    await new Promise(resolve => setTimeout(resolve, 5))
    active--
    return args[args.indexOf('--provider') + 1] === 'codex' && ++codexCalls === 1 ? { ...report(), stale: true } : report()
  })
  const readQuota = vi.fn(async () => WIDGET_QUOTA_AGENTS.map(provider => ({ provider, connection: 'connected' as const,
    primary: { label: 'Weekly', percent: 0, resetsAt: null }, details: [], planLabel: null, footerLines: [] })))
  const stop = startWidgetSnapshots(home, readUsage, readQuota, { cadenceMs: 60_000, usageRetryDelaysMs: [5, 10] })
  try {
    await vi.waitFor(async () => expect(JSON.parse(await readFile(destination, 'utf8')).version).toBe(2))
    expect(codexCalls).toBe(2)
    expect(maxActive).toBe(1)
    expect(readQuota).toHaveBeenCalledOnce()
  } finally { stop(); await rm(home, { recursive: true, force: true }) }
})

it('preserves the previous snapshot after bounded incomplete retries', async () => {
  const { writeFile } = await import('node:fs/promises')
  const home = await mkdtemp(path.join(os.tmpdir(), 'codeburn-widget-incomplete-'))
  const destination = path.join(home, 'Library', 'Containers', WIDGET_EXTENSION_ID, 'Data', 'Library', 'Application Support', 'CodeBurn Widgets', 'snapshot.json')
  await mkdir(path.dirname(destination), { recursive: true })
  const previous = JSON.stringify({ version: 2, updatedAt: '2020-01-01T00:00:00.000Z' })
  await writeFile(destination, previous)
  const readUsage = vi.fn(async () => ({ ...report(), hydration: { complete: false } }))
  const readQuota = vi.fn(async () => WIDGET_QUOTA_AGENTS.map(provider => ({ provider, connection: 'connected' as const,
    primary: { label: 'Weekly', percent: 0, resetsAt: null }, details: [], planLabel: null, footerLines: [] })))
  const stop = startWidgetSnapshots(home, readUsage, readQuota, { cadenceMs: 60_000, usageRetryDelaysMs: [5, 10] })
  try {
    await vi.waitFor(() => expect(readUsage).toHaveBeenCalledTimes(3))
    expect(await readFile(destination, 'utf8')).toBe(previous)
  } finally { stop(); await rm(home, { recursive: true, force: true }) }
})

it('merges mirrored remote devices, usage records, and deduplicated multi-account quotas into v2 snapshot', async () => {
  const { writeFile } = await import('node:fs/promises')
  const home = await mkdtemp(path.join(os.tmpdir(), 'codeburn-widget-v2-'))
  const container = path.join(home, 'Library', 'Containers', WIDGET_EXTENSION_ID, 'Data')
  const destination = path.join(container, 'Library', 'Application Support', 'CodeBurn Widgets', 'snapshot.json')
  const mirrorsDir = path.join(home, '.cache', 'codeburn', 'mirrors')
  await mkdir(container, { recursive: true })
  await mkdir(path.join(mirrorsDir, 'home-intel'), { recursive: true })

  const todayStr = [now.getFullYear(), now.getMonth() + 1, now.getDate()].map(v => String(v).padStart(2, '0')).join('-')
  await writeFile(path.join(mirrorsDir, 'devices-meta.json'), JSON.stringify({
    version: 1,
    devices: {
      'home-intel': {
        id: 'home-intel',
        name: 'home',
        online: true,
        lastSyncAt: now.toISOString(),
        accounts: [{ id: 'codex:remote1', provider: 'codex', label: 'Home Codex' }],
      },
    },
    cursors: {},
  }))
  await writeFile(path.join(mirrorsDir, 'home-intel', 'daily.json'), JSON.stringify([
    {
      date: todayStr,
      providers: {
        zcode: { inputTokens: 80, outputTokens: 20, cacheReadTokens: 0, cacheWriteTokens: 0 },
      },
      byAccount: {
        'codex:remote1': {
          inputTokens: 200,
          outputTokens: 50,
          cacheReadTokens: 100,
          cacheWriteTokens: 0,
          providers: {
            codex: { inputTokens: 200, outputTokens: 50, cacheReadTokens: 100, cacheWriteTokens: 0 },
          },
        },
      },
    },
  ]))
  await writeFile(path.join(mirrorsDir, 'home-intel', 'quota.json'), JSON.stringify([
    {
      provider: 'codex',
      accountId: 'codex:remote1',
      accountLabel: 'Home Codex',
      deviceId: 'home-intel',
      deviceName: 'home',
      updatedAt: now.toISOString(),
      connection: 'connected',
      primary: { label: 'Weekly', percent: 0.4, resetsAt: null },
      details: [],
    },
    {
      provider: 'zcode',
      accountId: 'zcode:local1',
      accountLabel: 'Shared ZCode',
      deviceId: 'home-intel',
      deviceName: 'home',
      updatedAt: new Date(now.getTime() - 60_000).toISOString(),
      connection: 'connected',
      primary: { label: 'Weekly', percent: 0.3, resetsAt: null },
      details: [],
    },
  ]))

  const readUsage = vi.fn(async (_args: string[]) => report(usage(todayStr, 100, 300)))
  const readQuota = vi.fn(async () => WIDGET_QUOTA_AGENTS.map(provider => ({
    provider,
    connection: 'connected' as const,
    accountId: `${provider}:local1`,
    accountLabel: `Local ${provider}`,
    primary: { label: 'Weekly', percent: 0.2, resetsAt: null },
    details: [],
    planLabel: null,
    footerLines: [],
  })))

  const stop = startWidgetSnapshots(home, readUsage, readQuota, { now: () => now, mirrorsDir })
  try {
    await vi.waitFor(async () => {
      const snapshot = JSON.parse(await readFile(destination, 'utf8'))
      expect(snapshot.version).toBe(2)
      expect(snapshot.devices.map((d: { id: string }) => d.id)).toContain('home-intel')
      expect(snapshot.usage.records.some((r: { deviceId: string; accountId: string; agent: string; tokens: number }) =>
        r.deviceId === 'home-intel' && r.accountId === 'codex:remote1' && r.agent === 'codex' && r.tokens === 350)).toBe(true)
      expect(snapshot.quota.entries.filter((e: { agent: string }) => e.agent === 'codex')).toHaveLength(2)
      const sharedZcode = snapshot.quota.entries.find((e: { agent: string; accountId: string }) =>
        e.agent === 'zcode' && e.accountId === 'zcode:local1')
      expect(sharedZcode?.deviceIds).toEqual(['home-intel', 'local'])
    })
  } finally {
    stop()
    await rm(home, { recursive: true, force: true })
  }
})

it('selects the larger daily or live source per device and provider, preferring live on ties', async () => {
  const { writeFile } = await import('node:fs/promises')
  const home = await mkdtemp(path.join(os.tmpdir(), 'codeburn-widget-live-'))
  const mirrorsDir = path.join(home, '.cache', 'codeburn', 'mirrors')
  const container = path.join(home, 'Library', 'Containers', WIDGET_EXTENSION_ID, 'Data')
  const destination = path.join(container, 'Library', 'Application Support', 'CodeBurn Widgets', 'snapshot.json')
  const today = [now.getFullYear(), now.getMonth() + 1, now.getDate()].map(v => String(v).padStart(2, '0')).join('-')
  await mkdir(container, { recursive: true })
  for (const device of ['live', 'sealed', 'tie', 'protected']) await mkdir(path.join(mirrorsDir, device, 'sessions'), { recursive: true })
  await writeFile(path.join(mirrorsDir, 'live', 'sessions', '2026-10.json'), '[]')
  await writeFile(path.join(mirrorsDir, 'live', 'daily.json'), JSON.stringify([{ date: today, providers: { codex: { inputTokens: 9, outputTokens: 1 }, zcode: { inputTokens: 50, outputTokens: 0 } } }]))
  await writeFile(path.join(mirrorsDir, 'sealed', 'daily.json'), JSON.stringify([{ date: today, providers: { codex: { inputTokens: 99, outputTokens: 1 } } }]))
  await writeFile(path.join(mirrorsDir, 'tie', 'daily.json'), JSON.stringify([{ date: today, providers: { codex: { inputTokens: 30, outputTokens: 5 } } }]))
  await writeFile(path.join(mirrorsDir, 'protected', 'daily.json'), JSON.stringify([{ date: today, byAccount: { known: { providers: { codex: { inputTokens: 30, outputTokens: 5 } } } } }]))
  const readUsage = vi.fn(async (args: string[]) => args[0] === '_widget-mirror-today'
    ? { day: today, records: [
      { day: today, deviceId: 'live', accountId: 'account', agent: 'codex', input: 30, cached: 20, tokens: 35 },
      { day: today, deviceId: 'sealed', accountId: 'account', agent: 'codex', input: 30, cached: 20, tokens: 35 },
      { day: today, deviceId: 'tie', accountId: 'account', agent: 'codex', input: 30, cached: 20, tokens: 35 },
      { day: today, deviceId: 'protected', accountId: 'unattributed', agent: 'codex', input: 30, cached: 0, tokens: 35 },
    ] }
    : report())
  const readQuota = vi.fn(async () => WIDGET_QUOTA_AGENTS.map(provider => ({ provider, connection: 'connected' as const,
    primary: { label: 'Weekly', percent: 0, resetsAt: null }, details: [], planLabel: null, footerLines: [] })))
  const stop = startWidgetSnapshots(home, readUsage, readQuota, { now: () => now, mirrorsDir })
  try {
    await vi.waitFor(async () => {
      const snapshot = JSON.parse(await readFile(destination, 'utf8'))
      expect(snapshot.usage.records).toEqual(expect.arrayContaining([
        { day: today, deviceId: 'live', accountId: 'account', agent: 'codex', input: 30, cached: 20, tokens: 35 },
        { day: today, deviceId: 'live', accountId: 'unattributed', agent: 'zcode', input: 50, cached: 0, tokens: 50 },
        { day: today, deviceId: 'sealed', accountId: 'unattributed', agent: 'codex', input: 99, cached: 0, tokens: 100 },
        { day: today, deviceId: 'tie', accountId: 'account', agent: 'codex', input: 30, cached: 20, tokens: 35 },
        { day: today, deviceId: 'protected', accountId: 'known', agent: 'codex', input: 30, cached: 0, tokens: 35 },
      ]))
      expect(snapshot.usage.records.filter((r: { deviceId: string }) => r.deviceId === 'sealed')).toHaveLength(1)
    })
  } finally {
    stop()
    await rm(home, { recursive: true, force: true })
  }
})

it('keeps the previous snapshot when live mirror reading fails', async () => {
  const { writeFile } = await import('node:fs/promises')
  const home = await mkdtemp(path.join(os.tmpdir(), 'codeburn-widget-live-failure-'))
  const mirrorsDir = path.join(home, '.cache', 'codeburn', 'mirrors')
  const container = path.join(home, 'Library', 'Containers', WIDGET_EXTENSION_ID, 'Data')
  const destination = path.join(container, 'Library', 'Application Support', 'CodeBurn Widgets', 'snapshot.json')
  await mkdir(path.dirname(destination), { recursive: true })
  await mkdir(path.join(mirrorsDir, 'home', 'sessions'), { recursive: true })
  await writeFile(path.join(mirrorsDir, 'home', 'sessions', '2026-10.json'), '[]')
  const previous = JSON.stringify({ version: 2, updatedAt: new Date(now.getTime() - 60_000).toISOString() })
  await writeFile(destination, previous)
  const readUsage = vi.fn(async (args: string[]) => {
    if (args[0] === '_widget-mirror-today') throw new Error('incomplete')
    return report()
  })
  const readQuota = vi.fn(async () => WIDGET_QUOTA_AGENTS.map(provider => ({ provider, connection: 'connected' as const,
    primary: { label: 'Weekly', percent: 0, resetsAt: null }, details: [], planLabel: null, footerLines: [] })))
  const stop = startWidgetSnapshots(home, readUsage, readQuota, { now: () => now, mirrorsDir })
  try {
    await vi.waitFor(() => expect(readUsage.mock.calls.some(([args]) => args[0] === '_widget-mirror-today')).toBe(true))
    expect(await readFile(destination, 'utf8')).toBe(previous)
  } finally {
    stop()
    await rm(home, { recursive: true, force: true })
  }
})
